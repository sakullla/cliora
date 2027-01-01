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
  await drawer.locator('[data-acp-diff-drawer-more]').click();
  await page.locator('[data-acp-diff-more-item="open-external"]').click();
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

test('line comments can be added with Ctrl+Enter, edited and deleted, and "send all" fills the draft without sending', async ({ page }) => {
  await installAcpMock(page, REVIEW_MOCK);
  await openWorkbench(page);
  const drawer = await openFileDrawer(page, 'C:/work/src/values.ts');

  // Hovering the line reveals "+ 批注" on its line number (park pointer off the drawer first).
  await page.mouse.move(0, 0);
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
  await expect(drawer.locator('[data-diff-file-comment-count]')).toHaveCount(0);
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
  const clear = drawer.locator('[data-acp-diff-comments-clear]');
  await clear.click();
  await expect(clear).toHaveAttribute('data-confirming', '');
  await clear.press('Escape');
  await expect(clear).not.toHaveAttribute('data-confirming', '');
  // Model an update without moving focus. An old confirmation cannot remove
  // the revised batch, even when its size stays the same.
  await card.last().locator('[data-diff-comment-edit]').click();
  await drawer.locator('[data-diff-comment-edit-input]').fill('更新的临时意见');
  await clear.click();
  await expect(clear).toHaveAttribute('data-confirming', '');
  await drawer.locator('[data-diff-comment-edit-save]').dispatchEvent('click');
  await expect(card.last()).toContainText('更新的临时意见');
  await expect(clear).not.toHaveAttribute('data-confirming', '');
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

test('AcpDiffDrawer opens Twiglane from its More menu and exposes Companion Terminal fallback without Open in IDE on failure', async ({ page }) => {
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

  await drawer.locator('[data-acp-diff-drawer-more]').click();
  await page.locator('[data-acp-diff-drawer-twiglane]').click();

  // Failure surfaces inline error plus Companion Terminal fallback (no Open in IDE button).
  const errorBanner = drawer.locator('[data-acp-diff-drawer-error][data-error-kind="twiglane"]');
  await expect(errorBanner).toBeVisible();
  const termFallback = drawer.locator('[data-acp-diff-twiglane-fallback-terminal]');
  await expect(termFallback).toBeVisible();
  await expect(drawer.locator('[data-acp-diff-twiglane-fallback-ide]')).toHaveCount(0);

  await termFallback.click();
  await expect.poll(() => page.evaluate(() => (window as any).__acpTest.companionTerminalOpens)).toEqual(['a1']);
});

test('the diff has one toolbar row at every width, its view tools in one menu, and the same keys', async ({ page }) => {
  await page.addInitScript(() => {
    (window as any).__copied = [];
    Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText: async (text: string) => { (window as any).__copied.push(text); } } });
  });
  await installAcpMock(page, {
    ...REVIEW_MOCK,
    worktreeChanges: {
      available: true, branch: 'feat/values',
      files: [
        { path: 'C:/work/src/values.ts', change: 'modify', added: 2, removed: 1, untracked: false },
        { path: 'C:/work/src/a-second-file-with-a-long-name.ts', change: 'add', added: 1, removed: 0, untracked: true },
      ],
    },
  });
  await openWorkbench(page);
  const drawer = await openFileDrawer(page, 'C:/work/src/values.ts');
  const toolbar = drawer.locator('[data-acp-diff-toolbar]');
  const menu = page.locator('[data-workbench-menu="root"]');
  const openMore = () => drawer.locator('[data-acp-diff-drawer-more]').click();
  await expect(drawer.locator('[data-diff-hunk-group="1"]')).toBeVisible();
  await expect(drawer.locator('[data-diff-view-toggle], [data-diff-wrap], [data-diff-copy-patch]')).toHaveCount(0);
  await expect(drawer.locator('[data-acp-diff-drawer-stats]')).toContainText('+2');
  await expect(drawer.locator('[data-diff-reviewed="0/2"]')).toBeVisible();

  // Both changes answer to the keys, and keeping one stays on its own bar.
  await drawer.focus();
  const activeHunk = drawer.locator('[data-diff-hunk-start]');
  await page.keyboard.press(']');
  await expect(activeHunk).toHaveAttribute('data-diff-hunk-index', '1');
  await page.keyboard.press('Shift+F7');
  await expect(activeHunk).toHaveAttribute('data-diff-hunk-index', '0');
  await drawer.locator('[data-diff-hunk-group="0"] [data-diff-hunk-keep]').click();
  await expect(drawer.locator('[data-diff-reviewed="1/2"]')).toBeVisible();

  await openMore();
  for (const id of ['hunk-next', 'hunk-prev', 'split-view', 'wrap', 'copy-patch', 'copy-new', 'copy-path', 'twiglane', 'open-external', 'locate']) {
    await expect(menu.locator(`[data-acp-diff-more-item="${id}"]`)).toBeVisible();
  }
  // Arrows inside the menu never change the file behind it; Esc closes only the menu.
  await page.keyboard.press('ArrowDown');
  await page.keyboard.press('Escape');
  await expect(menu).toHaveCount(0);
  await expect(drawer).toBeVisible();

  await openMore();
  await menu.locator('[data-acp-diff-more-item="split-view"]').click();
  await expect(drawer.locator('[data-content="diff"]')).toHaveAttribute('data-view-mode', 'split');
  await openMore();
  await expect(menu.locator('[data-acp-diff-more-item="split-view"]')).toHaveAttribute('aria-pressed', 'true');
  await menu.locator('[data-acp-diff-more-item="split-view"]').click();
  await openMore();
  await menu.locator('[data-acp-diff-more-item="wrap"]').click();
  await expect(drawer.locator('[role="table"][data-nowrap]').first()).toBeVisible();
  await openMore();
  await menu.locator('[data-acp-diff-more-item="copy-patch"]').click();
  await expect(drawer.locator('[data-acp-diff-drawer-more]')).toHaveAttribute('data-copy-result', 'copied');
  expect(await page.evaluate(() => (window as any).__copied[0])).toContain('+export const v2 = 20;');

  // The scope is one choice; the worktree adds the file switcher to the same row.
  await drawer.locator('[data-acp-diff-scope]').click();
  await expect(menu.locator('[data-acp-diff-drawer-scope="worktree"]')).toContainText('feat/values');
  await menu.locator('[data-acp-diff-drawer-scope="worktree"]').click();
  await expect(drawer.locator('[data-acp-diff-drawer-counter]')).toHaveText(/\/ 2/);
  await drawer.focus();
  await page.keyboard.press('ArrowDown');
  await expect(toolbar).toContainText('a-second-file-with-a-long-name.ts');
  for (const width of [1360, 900, 720]) {
    await page.setViewportSize({ width, height: 800 });
    await expect.poll(() => toolbar.evaluate((node) => {
      const box = node.getBoundingClientRect();
      const controls = [...node.querySelectorAll<HTMLElement>('button')].filter((item) => item.offsetParent !== null).map((item) => item.getBoundingClientRect());
      const middles = controls.map((item) => item.top + item.height / 2);
      return {
        oneRow: Math.max(...middles) - Math.min(...middles) <= 2,
        inside: controls.every((item) => item.left >= box.left && item.right <= box.right + 0.5),
        fits: node.scrollWidth <= node.clientWidth + 1,
      };
    }), { message: `toolbar at ${width}px` }).toEqual({ oneRow: true, inside: true, fits: true });
  }
});

test('the process line names only its lines when the title bar counts the same files', async ({ page }) => {
  await installAcpMock(page, { conversations: [diffSnapshot()] });
  await openWorkbench(page);
  const link = page.locator('[data-acp-process-files-link]');
  await expect(link).toHaveText('+2−1');
  await expect(link).toHaveAttribute('aria-label', /1 个改动文件/);
  await expect(page.locator('[data-tool="inspector"]')).toContainText('1');
});

test('the process line keeps its count when the session changed other files too', async ({ page }) => {
  await installAcpMock(page, {
    conversations: [diffSnapshot()],
    worktreeChanges: { available: true, branch: 'main', files: [{ path: 'C:/work/src/other.ts', change: 'add', added: 5, removed: 0, untracked: true }] },
  });
  await openWorkbench(page);
  await expect(page.locator('[data-tool="inspector"]')).toContainText('2');
  await expect(page.locator('[data-acp-process-files-link]')).toContainText('改动 1 个文件');
});

test('file filtering follows the review scope and keyboard choices across sidebar, tabs and overview', async ({ page }) => {
  const paths = ['home', 'tools', 'settings', 'history', 'library', 'sessions'].flatMap(folder =>
    ['index.ts', 'Layout.module.css', 'Search.tsx'].map(name => `C:/work/src/${folder}/${name}`));
  await page.setViewportSize({ width: 1360, height: 820 });
  await installAcpMock(page, {
    conversations: [diffSnapshot()],
    worktreeChanges: {
      available: true, branch: 'feat/filter-files',
      files: paths.map(path => ({ path, change: 'modify', added: 1, removed: 1, untracked: false })),
    },
    worktreeDiffs: Object.fromEntries(paths.map(path => [path, {
      path, change: 'modify', oldText: SAMPLE_OLD, newText: SAMPLE_NEW, binary: false, truncated: false, unifiedPatch: null,
    }])),
  });
  await openWorkbench(page);
  await page.locator('[data-tool="inspector"]').click();
  const inspector = page.locator('[data-acp-inspector]');
  await inspector.locator('[data-acp-inspector-scopes]').getByRole('radio', { name: /工作树|Git/i }).click();
  const search = inspector.locator('[data-acp-inspector-filter] input');
  const matches = inspector.locator('[data-acp-inspector-file]');
  await search.fill('index src\\settings');
  await expect(matches).toHaveCount(1);
  await expect(matches).toHaveAttribute('data-acp-inspector-file', 'C:/work/src/settings/index.ts');
  await expect(matches.locator('[data-file-part="name"] mark')).toHaveText('index');
  await expect(matches.locator('[data-file-part="folder"] mark')).toContainText(['src', 'settings']);
  await search.press('ArrowDown');
  await expect(matches).toBeFocused();
  await page.keyboard.press('Escape');
  await expect(search).toBeFocused();
  await search.fill('settings');
  await search.press('Enter');
  const drawer = inspector.locator('[data-acp-diff-drawer]');
  const field = drawer.locator('[data-acp-diff-drawer-filter]');
  const title = drawer.locator('[data-acp-diff-toolbar-path]');
  const counter = drawer.locator('[data-acp-diff-drawer-counter]');
  await expect(field).toHaveValue('settings');
  await expect(title).toHaveAttribute('title', 'C:/work/src/settings/index.ts');
  await expect(counter).toHaveText('1 / 3');

  // Filtering should not replace the current review with a different file until asked.
  await field.fill('library');
  await expect(counter).toHaveText('3 个文件');
  await expect(title).toHaveAttribute('title', 'C:/work/src/settings/index.ts');
  await field.dispatchEvent('keydown', { key: 'ArrowDown', code: 'ArrowDown', isComposing: true, bubbles: true });
  await expect(title).toHaveAttribute('title', 'C:/work/src/settings/index.ts');
  await field.press('ArrowDown');
  await expect(title).toHaveAttribute('title', 'C:/work/src/library/index.ts');
  await expect(field).toBeFocused();
  await field.fill('index history');
  await drawer.locator('[data-acp-diff-drawer-next]').click();
  await expect(title).toHaveAttribute('title', 'C:/work/src/history/index.ts');
  await expect(counter).toHaveText('1 / 1');
  await field.fill('tools');
  await field.press('ArrowUp');
  await expect(title).toHaveAttribute('title', 'C:/work/src/tools/Search.tsx');
  await expect(field).toBeFocused();
  await field.evaluate((node: HTMLInputElement) => node.setSelectionRange(1, 4));

  await page.setViewportSize({ width: 720, height: 480 });
  const narrow = drawer.locator('[data-acp-diff-strip-filter]');
  await expect(narrow).toHaveValue('tools');
  await expect(narrow).toBeFocused();
  expect(await narrow.evaluate((node: HTMLInputElement) => node.value.slice(node.selectionStart!, node.selectionEnd!))).toBe('ool');
  await narrow.press('Enter');
  const tab = drawer.getByRole('tab', { selected: true });
  await expect(tab).toBeFocused();
  await page.keyboard.press('ArrowLeft');
  await expect(title).toHaveAttribute('title', 'C:/work/src/tools/Layout.module.css');
  await expect(tab).toBeFocused();
  await page.setViewportSize({ width: 1360, height: 820 });
  await expect(drawer.getByRole('listbox')).toBeFocused();
  await expect(field).toHaveValue('tools');
  await drawer.locator('[data-acp-inspector-back]').click();
  await expect(search).toHaveValue('tools');
  await expect(matches).toHaveCount(3);
  await expect(matches.nth(1)).toBeFocused();
  await page.keyboard.press('Home');
  await expect(matches.first()).toBeFocused();
  await page.keyboard.press('ArrowUp');
  await expect(search).toBeFocused();
  await search.press('Escape');
  await expect(matches).toHaveCount(paths.length);
});

test('find in a long patch reaches virtualized rows past the first page and wraps without stealing focus', async ({ page }) => {
  const path = 'C:/work/src/values.ts';
  const lines = Array.from({ length: 650 }, (_, index) => `export const value${index} = ${index};`);
  lines[0] = 'export const Needle = "Needle";';
  lines[639] = 'export const needle = "last";';
  await installAcpMock(page, {
    ...REVIEW_MOCK,
    reviewFiles: { [path]: { baseText: '', currentText: lines.join('\n') } },
  });
  await openWorkbench(page);
  const drawer = await openFileDrawer(page, path);
  const virtual = drawer.locator('[data-virtualized="true"]');
  await expect(virtual).toBeVisible();
  await drawer.press('Control+f');
  const find = drawer.locator('[data-acp-diff-find]');
  const input = find.locator('input');
  const current = drawer.locator('[data-diff-find-current]');
  await expect(input).toBeFocused();
  await input.fill('Needle');
  await expect(find.getByRole('status')).toHaveText('1 / 2 行');
  await expect(current.locator('mark')).toHaveCount(2);
  await input.press('F3');
  await expect(current).toContainText('last');
  await expect(current.locator('mark')).toBeInViewport();
  await expect(input).toBeFocused();
  await expect.poll(() => virtual.locator('[role="row"]').count()).toBeLessThan(100);
  await input.press('Enter');
  await expect(current).toContainText('Needle');
  await expect(current.locator('mark').first()).toBeInViewport();
  await input.press('Shift+Enter');
  await expect(current.locator('mark')).toBeInViewport();
  await find.getByRole('button', { name: '区分大小写' }).click();
  await expect(find.getByRole('status')).toHaveText('1 / 1 行');
  await expect(current).toContainText('Needle');
  await input.fill('not in this patch');
  await expect(find.getByRole('status')).toHaveText('无匹配');
  await expect(find.getByRole('button', { name: '下一处' })).toBeDisabled();
  await input.fill('value');
  await input.dispatchEvent('compositionstart');
  await input.press('Enter');
  await input.press('Escape');
  await expect(find.getByRole('status')).toHaveText('1 / 648 行');
  await input.dispatchEvent('compositionend');
  await find.getByRole('button', { name: /关闭/ }).click();
  await expect(find).toHaveCount(0);
  await expect(drawer).toBeFocused();
  await expect(drawer.locator('[data-diff-find-current]')).toHaveCount(0);
});

test('find in diff reveals a kept change and preserves the unsaved line comment when switching views', async ({ page }) => {
  await page.setViewportSize({ width: 1920, height: 960 });
  await installAcpMock(page, REVIEW_MOCK);
  await openWorkbench(page);
  const drawer = await openFileDrawer(page, 'C:/work/src/values.ts');
  const more = drawer.locator('[data-acp-diff-drawer-more]');
  const first = drawer.locator('[data-diff-hunk-group="0"]');
  await first.locator('[data-diff-hunk-keep]').click();
  await expect(first).toHaveAttribute('data-folded', 'true');
  const other = drawer.locator('[data-diff-hunk-group="1"] [data-op="insert"]').first();
  await other.hover();
  await other.locator('[data-diff-comment-add]').click();
  const draft = drawer.locator('[data-diff-comment-input]');
  await draft.fill('未提交的批注');
  await more.click();
  await page.locator('[data-acp-diff-more-item="find"]').click();
  const input = drawer.locator('[data-acp-diff-find] input');
  const current = drawer.locator('[data-diff-find-current]');
  await expect(input).toBeFocused();
  await input.fill('v2 =');
  await expect(first).not.toHaveAttribute('data-folded', 'true');
  await expect(current).toHaveText('export const v2 = 2;');
  await more.click();
  await page.locator('[data-acp-diff-more-item="split-view"]').click();
  await expect(drawer.locator('[data-view-mode="split"] [data-side="old"] [data-diff-find-current]')).toBeVisible();
  await input.press('Enter');
  await expect(current).toHaveText('export const v2 = 20;');
  await expect(drawer.locator('[data-side="new"] [data-diff-find-current]')).toBeVisible();
  await input.fill('v1 =');
  await expect(drawer.locator('[data-acp-diff-find] [role="status"]')).toHaveText('1 / 1 行');
  await page.setViewportSize({ width: 720, height: 480 });
  await expect(current.locator('mark')).toBeInViewport();
  await input.press('Escape');
  await expect(draft).toHaveValue('未提交的批注');
  await expect(drawer.locator('[data-diff-reviewed="1/2"]')).toBeVisible();
  await expect(drawer.locator('[data-diff-comment-body]')).toHaveCount(0);
});

test('comment jumps only clear an obstructing destination filter and keep the source list intact', async ({ page }) => {
  const paths = Array.from({ length: 10 }, (_, i) => `C:/work/src/item-${i}.ts`);
  const current = (index: number) => `export const result = ${index};`;
  await page.setViewportSize({ width: 1440, height: 810 });
  await installAcpMock(page, {
    conversations: [diffSnapshot({
      timeline: paths.map((path, index) => toolItem(`edit-${index}`, {
        title: path, toolKind: 'edit', status: 'completed', turnId: 'turn-1',
        content: [{ type: 'diff', path, oldText: null, newText: current(index) }],
        locations: [{ path, line: 1 }],
      })),
    })],
    worktreeChanges: {
      available: true, branch: 'shortlist',
      files: paths.map(path => ({ path, change: 'add', added: 1, removed: 0, untracked: true })),
    },
    worktreeDiffs: Object.fromEntries(paths.map((path, index) => [path, {
      path, change: 'add', oldText: null, newText: current(index), unifiedPatch: null, binary: false, truncated: false,
    }])),
  });
  await openWorkbench(page);
  const drawer = await openFileDrawer(page, paths[0]);
  const field = drawer.locator('[data-acp-diff-drawer-filter]');
  const worktree = async () => {
    await drawer.locator('[data-acp-diff-scope]').click();
    await page.locator('[data-acp-diff-drawer-scope="worktree"]').click();
  };
  await drawer.locator('[data-op="insert"]').first().hover();
  await drawer.locator('[data-diff-comment-add]').first().click();
  await drawer.locator('[data-diff-comment-input]').fill('返回这里');
  await drawer.locator('[data-diff-comment-save]').click();
  const card = drawer.locator('[data-diff-comment-card]');
  await expect(card).toBeVisible();
  await field.fill('item-9');
  await worktree();
  await expect(field).toHaveValue('');
  await field.fill('item-4');
  await drawer.locator('[data-acp-diff-comments-toggle]').click();
  const destination = drawer.locator('[data-acp-diff-comments-list] button').first();
  await expect(destination).toContainText('item-0.ts');
  await destination.click();
  await expect(drawer.locator('[data-acp-diff-scope="all"]')).toBeVisible();
  await expect(card).toBeFocused();
  await expect(field).toHaveValue('');
  await worktree();
  await expect(field).toHaveValue('item-4');
  await expect(drawer.locator('[data-acp-diff-drawer-counter]')).toHaveText('1 / 1');
  await expect(drawer.locator('[data-acp-diff-content]')).toContainText(current(4));
});

test('find searches separate edits to one file and accepts a code selection', async ({ page }) => {
  const path = 'C:/work/src/constants.ts';
  await installAcpMock(page, {
    conversations: [diffSnapshot({
      timeline: ['alpha', 'beta', 'gamma'].map((value, index) => toolItem(`step-${index}`, {
        title: value, toolKind: 'edit', status: 'completed', turnId: 'turn-1',
        content: [{ type: 'diff', path, oldText: null, newText: `const sample = "${value}";` }],
        locations: [{ path, line: 1 }],
      })),
    })],
  });
  // The colors come after the text. They must not take a selection away that was made before.
  let color = () => {};
  const colored = new Promise<void>((resolve) => { color = resolve; });
  await page.route('**/acpHighlight-*.js', async (route) => { await colored; await route.continue(); });
  await openWorkbench(page);
  const drawer = await openFileDrawer(page, path);
  const lines = drawer.locator('[data-op="insert"]');
  await expect(lines).toHaveCount(3);
  await drawer.focus();
  await lines.first().evaluate(row => {
    const walker = document.createTreeWalker(row, NodeFilter.SHOW_TEXT);
    let text = walker.nextNode();
    while (text && !text.textContent?.includes('sample')) text = walker.nextNode();
    if (!text) throw new Error('missing sample');
    const start = text.textContent!.indexOf('sample');
    window.getSelection()!.setBaseAndExtent(text, start, text, start + 6);
  });
  const loaded = page.waitForResponse('**/acpHighlight-*.js');
  color();
  await (await loaded).finished();
  // A fixed window: nothing may change while the selection stands.
  await page.waitForTimeout(300);
  expect(await page.evaluate(() => String(window.getSelection()))).toBe('sample');
  await expect(lines.first().locator('.tok-keyword')).toHaveCount(0);
  await page.keyboard.press('Control+f');
  const field = drawer.locator('[data-acp-diff-find] input');
  const current = drawer.locator('[data-diff-find-current]');
  await expect(field).toHaveValue('sample');
  await expect(current).toContainText('alpha');
  await field.press('Shift+F3');
  await expect(current).toContainText('gamma');
  await field.press('Shift+Enter');
  await expect(current).toContainText('beta');
  await field.fill('gamma');
  await expect(current).toContainText('gamma');
  await field.press('Escape');
  await expect(drawer).toBeFocused();
  await expect(lines.first().locator('.tok-keyword')).toBeVisible();
});