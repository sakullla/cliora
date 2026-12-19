import { expect, test } from './sharedPage';
import type { Locator, Page } from '@playwright/test';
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

test('focused Changes & Diff drawer opens without the legacy Activity tab and switches between Session and Git Worktree scopes', async ({ page }) => {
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

  // The legacy Activity tab stays gone.
  await expect(inspector.getByRole('tab', { name: /动态|Activity/ })).toHaveCount(0);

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

  // Open file diff and unconditionally exercise single-hunk revert ([data-diff-hunk-reject]).
  await inspector.locator('[data-acp-inspector-file="C:/work/src/math.ts"]').click();
  const drawer = page.locator('[data-acp-diff-drawer]');
  await expect(drawer).toBeVisible();

  const revertHunkBtn = drawer.locator('[data-diff-hunk-reject]').first();
  await expect(revertHunkBtn).toBeVisible();
  await revertHunkBtn.click();
  await expect.poll(() => page.evaluate(() => (window as any).__acpTest.hunkReverts.length)).toBe(1);

  // Return to overview and trigger checkpoint single-file revert preview + confirm.
  const backBtn = drawer.locator('[data-acp-inspector-back]');
  await expect(backBtn).toBeVisible();
  await backBtn.click();
  const fileRevertBtn = inspector.locator('[data-acp-checkpoint-revert-file="C:/work/src/math.ts"]');
  await expect(fileRevertBtn).toBeVisible();
  await fileRevertBtn.click();

  const revertDialog = page.locator('[data-acp-revert-dialog]');
  await expect(revertDialog).toBeVisible();
  await page.locator('[data-acp-revert-confirm]').click();
  await expect.poll(() => page.evaluate(() => (window as any).__acpTest.reverts)).toContainEqual(['a1', 'turn-1', 'C:/work/src/math.ts']);
});

test('worktree scope reports clear non-Git, SSH unverified, and unsupported endpoint unavailable states', async ({ page }) => {
  await installAcpMock(page, {
    conversations: [
      diffSnapshot({ id: 'a1', info: { title: '非 Git 目录', updatedAt: null, usage: null } }),
      diffSnapshot({
        id: 'a2',
        info: { title: '未验证 SSH', updatedAt: null, usage: null },
        transport: { kind: 'sshStdio', target: 'remote', name: null, host: 'ssh-fixture', scheme: null, secure: null, auth: 'none', generation: 1, phase: 'ready', error: null },
        services: { kind: 'remote', fs: false, terminal: false, files: false, reason: 'sshTargetChannelUnverified' },
      }),
      diffSnapshot({
        id: 'a3',
        info: { title: '不支持的端点', updatedAt: null, usage: null },
        transport: { kind: 'http', target: 'endpoint', name: 'Local Endpoint', host: '127.0.0.1:4312', scheme: null, secure: false, auth: 'none', generation: 1, phase: 'ready', error: null },
        services: { kind: 'endpoint', fs: false, terminal: false, files: false, reason: 'endpointTransportNoTargetAccess' },
      }),
    ],
    worktreeChanges: {
      a1: { available: false, reason: 'not_git_repo', branch: null, files: [], truncated: false },
      a2: { available: false, reason: 'ssh_unverified', branch: null, files: [], truncated: false },
      a3: { available: false, reason: 'endpoint_unsupported', branch: null, files: [], truncated: false },
    },
  });
  await openWorkbench(page);

  const checkUnavailable = async (sessionId: string, reason: string, expectedText: string) => {
    await page.locator(`[role="tab"][data-session-id="${sessionId}"]`).click();
    const inspector = page.locator(`[data-acp-body="${sessionId}"] [data-acp-inspector]`);
    if (!(await inspector.isVisible())) {
      await page.locator('[data-tool="inspector"]').click();
      await expect(inspector).toBeVisible();
    }
    await inspector.locator('[data-acp-inspector-scopes]').getByRole('radio', { name: /工作树|Git/i }).click();
    await expect(inspector.locator(`[data-acp-worktree-unavailable="${reason}"]`)).toBeVisible();
    await expect(inspector).toContainText(expectedText);
  };

  await checkUnavailable('a1', 'not_git_repo', '不是 Git 仓库');
  await checkUnavailable('a2', 'ssh_unverified', 'SSH');
  await checkUnavailable('a3', 'endpoint_unsupported', '端点暂不支持');
});

test('worktree diff read failure displays error card and retries cleanly back to loaded diff', async ({ page }) => {
  await installAcpMock(page, {
    conversations: [diffSnapshot()],
    worktreeChanges: {
      available: true,
      reason: null,
      branch: 'main',
      files: [{ path: 'C:/work/src/missing.ts', oldPath: null, status: 'modify', staged: false, unstaged: true, additions: 1, deletions: 0 }],
      truncated: false,
    },
    worktreeDiffs: {
      'C:/work/src/missing.ts': {
        path: 'C:/work/src/missing.ts',
        oldPath: null,
        change: 'modify',
        oldText: 'export const recovered = false;\n',
        newText: 'export const recovered = true;\n',
        isBinary: false,
        truncated: false,
      },
    },
  });
  // Fail the first worktree diff read, then allow retry to succeed.
  await page.addInitScript(() => {
    const win = window as any;
    let failedOnce = false;
    const origInvoke = win.__TAURI_INTERNALS__.invoke;
    win.__TAURI_INTERNALS__.invoke = async (command: string, args: any) => {
      if (command === 'acp_worktree_file_diff' && !failedOnce) {
        failedOnce = true;
        throw { message: '临时读取工作树 Diff 失败' };
      }
      return origInvoke(command, args);
    };
  });
  await openWorkbench(page);

  await page.locator('[data-tool="inspector"]').click();
  const inspector = page.locator('[data-acp-inspector]');
  await inspector.locator('[data-acp-inspector-scopes]').getByRole('radio', { name: /工作树|Git/i }).click();
  await inspector.locator('[data-acp-inspector-file="C:/work/src/missing.ts"]').click();

  const errorCard = page.locator('[data-acp-diff-error-card]');
  await expect(errorCard).toBeVisible();
  await expect(errorCard).toContainText('临时读取工作树 Diff 失败');
  const retryBtn = errorCard.locator('[data-acp-diff-error-retry]');
  await expect(retryBtn).toBeVisible();
  await retryBtn.click();

  await expect(errorCard).toHaveCount(0);
  await expect(page.locator('[data-acp-diff-drawer]')).toContainText('export const recovered = true;');
});

// Two separate hunks: line 2 changes, and a line is added after line 10.
const REVIEW_OLD = Array.from({ length: 14 }, (_, index) => `export const v${index + 1} = ${index + 1};`).join('\n') + '\n';
const REVIEW_NEW = REVIEW_OLD
  .replace('export const v2 = 2;', 'export const v2 = 20;')
  .replace('export const v10 = 10;\n', 'export const v10 = 10;\nexport const v10b = 105;\n');

function reviewSnapshot(overrides: Record<string, unknown> = {}) {
  return snapshot({
    id: 'a1',
    directory: 'C:/work',
    timeline: [
      { kind: 'message', id: 'u1', role: 'user', text: '调整常量', truncated: false, turnId: 'turn-1', subagent: null },
      toolItem('call-edit', {
        title: '编辑 values.ts',
        toolKind: 'edit',
        status: 'completed',
        content: [{ type: 'diff', path: 'C:/work/src/values.ts', oldText: REVIEW_OLD, newText: REVIEW_NEW }],
        locations: [{ path: 'C:/work/src/values.ts', line: 2 }],
        turnId: 'turn-1',
      }),
      agentMessage('m1', '已调整。', { turnId: 'turn-1' }),
    ],
    ...overrides,
  });
}

const REVIEW_MOCK = {
  conversations: [reviewSnapshot()],
  checkpoints: {
    available: true,
    reason: null,
    items: [{ turnId: 'turn-1', promptPreview: '调整常量', createdAtMs: 1730000000000, changedFiles: 1, paths: ['C:/work/src/values.ts'] }],
  },
  reviewFiles: { 'C:/work/src/values.ts': { baseText: REVIEW_OLD, currentText: REVIEW_NEW } },
};

async function openFileDrawer(page: Page, path: string): Promise<Locator> {
  await page.locator('[data-tool="inspector"]').click();
  const inspector = page.locator('[data-acp-inspector]');
  await expect(inspector).toBeVisible();
  await inspector.locator(`[data-acp-inspector-file="${path}"]`).click();
  const drawer = page.locator('[data-acp-diff-drawer]');
  await expect(drawer).toBeVisible();
  return drawer;
}

function intersects(a: { x: number; y: number; width: number; height: number }, b: { x: number; y: number; width: number; height: number }) {
  return a.x < b.x + b.width && b.x < a.x + a.width && a.y < b.y + b.height && b.y < a.y + a.height;
}

test('keeping a hunk folds it to its header, counts the file as reviewed, and survives a reload; hunk actions sit in the header, not on the code', async ({ page }) => {
  await installAcpMock(page, REVIEW_MOCK);
  await openWorkbench(page);
  let drawer = await openFileDrawer(page, 'C:/work/src/values.ts');

  await expect(drawer.locator('[data-acp-diff-net]')).toBeVisible();
  await expect(drawer.locator('[data-diff-hunk-group]')).toHaveCount(2);
  await expect(drawer.locator('[data-diff-reviewed]')).toHaveAttribute('data-diff-reviewed', '0/2');
  await expect(drawer.locator('[data-diff-reviewed]')).toContainText('已审 0/2');

  // The actions are in the hunk's own header row: no overlap with the first code line.
  const firstGroup = drawer.locator('[data-diff-hunk-group="0"]');
  const firstCode = firstGroup.locator('[data-op] [role="cell"]').last();
  for (const selector of ['[data-diff-hunk-keep]', '[data-diff-hunk-reject]']) {
    const button = firstGroup.locator(selector);
    await expect(button).toBeVisible();
    const buttonBox = await button.boundingBox();
    const codeBox = await firstCode.boundingBox();
    expect(buttonBox && codeBox).toBeTruthy();
    expect(intersects(buttonBox!, codeBox!)).toBe(false);
  }

  await firstGroup.locator('[data-diff-hunk-keep]').click();
  await expect(firstGroup).toHaveAttribute('data-folded', 'true');
  await expect(firstGroup.locator('[data-op]')).toHaveCount(0);
  await expect(firstGroup.locator('[data-diff-hunk-head]')).toContainText('已保留');
  await expect(drawer.locator('[data-diff-reviewed]')).toHaveAttribute('data-diff-reviewed', '1/2');
  await expect(drawer.locator('[data-diff-reviewed]')).toContainText('已审 1/2');
  // A pure review mark: nothing was reverted on disk.
  expect(await page.evaluate(() => (window as any).__acpTest.hunkReverts.length)).toBe(0);

  // The mark is stored locally and still there after a reload.
  await page.reload();
  await openWorkbench(page);
  drawer = await openFileDrawer(page, 'C:/work/src/values.ts');
  await expect(drawer.locator('[data-diff-reviewed]')).toHaveAttribute('data-diff-reviewed', '1/2');
  const keptGroup = drawer.locator('[data-diff-hunk-group="0"]');
  await expect(keptGroup).toHaveAttribute('data-folded', 'true');

  // Unfold to read it again, then unkeep.
  await keptGroup.locator('[data-diff-hunk-fold]').click();
  await expect(keptGroup.locator('[data-op]').first()).toBeVisible();
  await keptGroup.locator('[data-diff-hunk-unkeep]').click();
  await expect(drawer.locator('[data-diff-reviewed]')).toHaveAttribute('data-diff-reviewed', '0/2');
  await expect(keptGroup.locator('[data-diff-hunk-keep]')).toBeVisible();
});

test('line comments can be added with Ctrl+Enter, edited and deleted, and "send all" fills the draft without sending', async ({ page }) => {
  await installAcpMock(page, REVIEW_MOCK);
  await openWorkbench(page);
  const drawer = await openFileDrawer(page, 'C:/work/src/values.ts');

  // Hovering the line reveals "+ 批注" on its line number.
  const row = drawer.locator('[data-diff-hunk-group="0"] [data-op="insert"]').first();
  const trigger = row.locator('[data-diff-comment-add][data-side="new"][data-line="2"]');
  await expect(trigger).toHaveCSS('opacity', '0');
  await row.hover();
  await expect(trigger).toHaveCSS('opacity', '1');
  await expect(trigger).toHaveAttribute('aria-label', '在第 2 行添加批注');
  await trigger.click();

  const input = drawer.locator('[data-diff-comment-input]');
  await expect(input).toBeFocused();
  await input.fill('改成 20 的原因需要写进注释');
  await input.press('Control+Enter');
  const card = drawer.locator('[data-diff-comment-card]');
  await expect(card).toHaveCount(1);
  await expect(card).toContainText('改成 20 的原因需要写进注释');
  await expect(drawer.locator('[data-diff-file-comment-count]')).toHaveAttribute('data-diff-file-comment-count', '1');
  await expect(drawer.locator('[data-acp-diff-comments-count]')).toContainText('1 条批注');

  // Edit.
  await card.locator('[data-diff-comment-edit]').click();
  const editInput = card.locator('[data-diff-comment-edit-input]');
  await editInput.fill('请在注释里说明为什么改成 20');
  await editInput.press('Control+Enter');
  await expect(card.locator('[data-diff-comment-body]')).toHaveText('请在注释里说明为什么改成 20');

  await drawer.locator('[data-acp-diff-comments-send]').click();
  const reviewDraft = page.locator('[data-acp-body="a1"] [data-acp-input-wrap] textarea');
  await expect(reviewDraft).toHaveValue(/请在注释里说明为什么改成 20/);
  await card.locator('[data-diff-comment-edit]').click();
  await editInput.fill('修订后的意见');
  await editInput.press('Control+Enter');
  await drawer.locator('[data-acp-diff-comments-send]').click();
  await expect(reviewDraft).toHaveValue(/修订后的意见/);
  await expect(reviewDraft).not.toHaveValue(/请在注释里说明为什么改成 20/);
  await card.locator('[data-diff-comment-edit]').click();
  await editInput.fill('请在注释里说明为什么改成 20');
  await editInput.press('Control+Enter');
  // A second comment on the added line of the other hunk, then delete it.
  const otherRow = drawer.locator('[data-diff-hunk-group="1"] [data-op="insert"]').first();
  await otherRow.hover();
  await otherRow.locator('[data-diff-comment-add]').click();
  await drawer.locator('[data-diff-comment-input]').fill('临时意见');
  await drawer.locator('[data-diff-comment-save]').click();
  await expect(drawer.locator('[data-diff-comment-card]')).toHaveCount(2);
  await expect(drawer.locator('[data-acp-diff-comments-count]')).toContainText('2 条批注');
  await drawer.locator('[data-acp-diff-comments-send]').click();
  await expect(reviewDraft).toHaveValue(/临时意见/);
  expect((await reviewDraft.inputValue()).match(/## Diff Review/g)).toHaveLength(1);
  await drawer.locator('[data-diff-comment-card]').filter({ hasText: '临时意见' }).locator('[data-diff-comment-delete]').click();
  await expect(drawer.locator('[data-diff-comment-card]')).toHaveCount(1);
  await expect(drawer.locator('[data-acp-diff-comments-count]')).toContainText('1 条批注');

  // Send all: Markdown with file:line, the code excerpt and the note lands in the draft; nothing is sent.
  await drawer.locator('[data-acp-diff-comments-send]').click();
  await expect(drawer.locator('[data-acp-diff-comments-notice="inserted"]')).toBeVisible();
  const composer = page.locator('[data-acp-body="a1"] [data-acp-input-wrap] textarea');
  await expect(composer).toHaveValue(/## Diff Review \(1 comment\)/);
  const draft = await composer.inputValue();
  expect(draft).toContain('`src/values.ts:2` (added)');
  expect(draft).toContain('> `+ export const v2 = 20;`');
  expect(draft).toContain('请在注释里说明为什么改成 20');
  expect(await page.evaluate(() => (window as any).__acpTest.prompts.length)).toBe(0);
  await expect(drawer.locator('[data-diff-comment-sent]')).toHaveCount(0);
  await expect(drawer.locator('[data-acp-diff-comments-sent]')).toHaveCount(0);
  await drawer.locator('[data-acp-diff-comments-send]').click();
  await expect(composer).toHaveValue(draft);

  // Clear removes every comment.
  await drawer.locator('[data-acp-diff-comments-clear]').click();
  await expect(drawer.locator('[data-acp-diff-comments-bar]')).toHaveCount(0);
  await expect(drawer.locator('[data-diff-comment-card]')).toHaveCount(0);
});

test('an SSH session can comment on diffs but has no keep or reject', async ({ page }) => {
  await installAcpMock(page, {
    conversations: [reviewSnapshot({
      transport: { kind: 'sshStdio', target: 'remote', name: null, host: 'ssh-fixture', scheme: null, secure: null, auth: 'none', generation: 1, phase: 'ready', error: null },
      services: { kind: 'remote', fs: false, terminal: false, files: false, reason: 'sshTargetChannelUnverified' },
    })],
  });
  await openWorkbench(page);
  const drawer = await openFileDrawer(page, 'C:/work/src/values.ts');
  await expect(drawer).toContainText('export const v2 = 20;');

  await expect(drawer.locator('[data-diff-hunk-keep]')).toHaveCount(0);
  await expect(drawer.locator('[data-diff-hunk-reject]')).toHaveCount(0);
  await expect(drawer.locator('[data-diff-reviewed]')).toHaveCount(0);

  const row = drawer.locator('[data-op="insert"]').first();
  await row.hover();
  await row.locator('[data-diff-comment-add]').click();
  await drawer.locator('[data-diff-comment-input]').fill('远端也可以批注');
  await drawer.locator('[data-diff-comment-input]').press('Control+Enter');
  await expect(drawer.locator('[data-diff-comment-card]')).toContainText('远端也可以批注');
  await expect(drawer.locator('[data-acp-diff-comments-count]')).toContainText('1 条批注');
});

test('a long worktree branch name truncates with an ellipsis inside the drawer chip', async ({ page }) => {
  const branch = 'feature/an-extremely-long-branch-name-that-cannot-fit-into-the-toolbar-chip';
  await installAcpMock(page, {
    conversations: [diffSnapshot()],
    worktreeChanges: {
      available: true,
      reason: null,
      branch,
      files: [{ path: 'C:/work/src/math.ts', oldPath: null, status: 'modify', staged: false, unstaged: true, additions: 2, deletions: 1 }],
      truncated: false,
    },
    worktreeDiffs: {
      'C:/work/src/math.ts': { path: 'C:/work/src/math.ts', oldPath: null, change: 'modify', oldText: SAMPLE_OLD, newText: SAMPLE_NEW, isBinary: false, truncated: false },
    },
  });
  await page.setViewportSize({ width: 1600, height: 900 });
  await openWorkbench(page);
  await page.locator('[data-tool="inspector"]').click();
  const inspector = page.locator('[data-acp-inspector]');
  await inspector.locator('[data-acp-inspector-scopes]').getByRole('radio', { name: /工作树|Git/i }).click();
  await inspector.locator('[data-acp-inspector-file="C:/work/src/math.ts"]').click();
  const drawer = page.locator('[data-acp-diff-drawer]');
  const name = drawer.locator('[data-acp-worktree-branch-name]');
  await expect(name).toBeVisible();
  await expect(name).toHaveCSS('text-overflow', 'ellipsis');
  const fit = await name.evaluate((node) => ({ scroll: node.scrollWidth, client: node.clientWidth }));
  expect(fit.client).toBeGreaterThan(0);
  expect(fit.scroll).toBeGreaterThan(fit.client);
  const chip = drawer.locator('[data-acp-worktree-branch]');
  const chipBox = await chip.boundingBox();
  const nameBox = await name.boundingBox();
  expect(nameBox!.x + nameBox!.width).toBeLessThanOrEqual(chipBox!.x + chipBox!.width + 0.5);
});

test('AcpDiffDrawer promotes Twiglane to a primary toolbar action even in narrow widths and exposes Companion Terminal / Open in IDE fallbacks on failure', async ({ page }) => {
  await installAcpMock(page, {
    conversations: [diffSnapshot()],
    failTwiglane: 'Twiglane 未安装或未响应',
  });
  await page.setViewportSize({ width: 760, height: 800 });
  await openWorkbench(page);

  await page.locator('[data-tool="inspector"]').click();
  const inspector = page.locator('[data-acp-inspector]');
  await expect(inspector).toBeVisible();
  await inspector.locator('[data-acp-inspector-file="C:/work/src/math.ts"]').click();

  const drawer = page.locator('[data-acp-diff-drawer]');
  await expect(drawer).toBeVisible();

  // Even in narrow width, Twiglane stays promoted directly in the toolbar (never buried in ⋯).
  const twiglaneBtn = drawer.locator('[data-acp-diff-drawer-twiglane][data-primary="true"]');
  await expect(twiglaneBtn).toBeVisible();
  await twiglaneBtn.click();

  // Failure surfaces inline error plus Companion Terminal & Open in IDE fallback buttons.
  const errorBanner = drawer.locator('[data-acp-diff-drawer-error][data-error-kind="twiglane"]');
  await expect(errorBanner).toBeVisible();
  const termFallback = drawer.locator('[data-acp-diff-twiglane-fallback-terminal]');
  const ideFallback = drawer.locator('[data-acp-diff-twiglane-fallback-ide]');
  await expect(termFallback).toBeVisible();
  await expect(ideFallback).toBeVisible();

  await termFallback.click();
  await expect.poll(() => page.evaluate(() => (window as any).__acpTest.companionTerminalOpens)).toEqual(['a1']);
  await ideFallback.click();
  await expect.poll(() => page.evaluate(() => (window as any).__acpTest.ideOpens)).toEqual([['a1', 'vscode', 'C:/work']]);
});

test('remote SSH and HTTP endpoint sessions never expose local Companion Terminal or Open in IDE fallbacks when Twiglane fails', async ({ page }) => {
  await installAcpMock(page, {
    conversations: [
      diffSnapshot({
        id: 'ssh-1',
        hasSshOwner: true,
        transport: { kind: 'sshStdio', target: 'remote', name: null, host: 'ssh-fixture', scheme: null, secure: null, auth: 'none', generation: 1, phase: 'ready', error: null },
        services: { kind: 'remote', fs: false, terminal: false, files: false, reason: 'sshTargetChannelUnverified' },
      }),
      diffSnapshot({
        id: 'ep-1',
        transport: { kind: 'http', target: 'endpoint', name: 'Remote Endpoint', host: '127.0.0.1:4312', scheme: null, secure: false, auth: 'none', generation: 1, phase: 'ready', error: null },
        connection: { preference: 'v1', requested: 1, version: 1, generation: 1, transport: 'http', target: 'endpoint', downgrade: null, limits: [] },
        services: { kind: 'endpoint', fs: false, terminal: false, files: false, reason: 'endpointTransportNoTargetAccess' },
      }),
    ],
    failTwiglane: 'Twiglane 远端不可用',
  });
  await openWorkbench(page);

  for (const sessionId of ['ssh-1', 'ep-1']) {
    await page.locator(`[role="tab"][data-session-id="${sessionId}"]`).click();
    const body = page.locator(`[data-acp-body="${sessionId}"]`);
    const inspector = body.locator('[data-acp-inspector]');
    if (!(await inspector.isVisible())) {
      await page.locator('[data-tool="inspector"]').click();
      await expect(inspector).toBeVisible();
    }
    await inspector.locator('[data-acp-inspector-file="C:/work/src/math.ts"]').click();
    const drawer = body.locator('[data-acp-diff-drawer]');
    await expect(drawer).toBeVisible();
    await drawer.locator('[data-acp-diff-drawer-twiglane]').click();
    await expect(drawer.locator('[data-acp-diff-drawer-error][data-error-kind="twiglane"]')).toBeVisible();
    await expect(drawer.locator('[data-acp-diff-twiglane-fallbacks]')).toHaveCount(0);
    await expect(drawer.locator('[data-acp-diff-twiglane-fallback-terminal]')).toHaveCount(0);
    await expect(drawer.locator('[data-acp-diff-twiglane-fallback-ide]')).toHaveCount(0);
  }
});
