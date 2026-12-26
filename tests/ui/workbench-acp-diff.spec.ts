import { expect, freshPage, test } from './sharedPage';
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
  await page.setViewportSize({ width: 720, height: 480 });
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
        throw { message: '临时读取工作树 Diff 失败 ' + 'nested/path/'.repeat(64) };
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
  await page.locator('[data-acp-body]').first().evaluate(node => { node.style.maxWidth = '320px'; });
  await expect(errorCard).toContainText('临时读取工作树 Diff 失败');
  const retryBtn = errorCard.locator('[data-acp-diff-error-retry]');
  await expect(retryBtn).toBeInViewport({ ratio: 1 });
  await expect(errorCard.locator('[data-acp-diff-error-copy]')).toBeInViewport({ ratio: 1 });
  expect(await errorCard.evaluate(node => node.scrollWidth - node.clientWidth)).toBeLessThanOrEqual(1);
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

test('a full-pane review keeps the draft and plan out of the tab order and returns to the reviewed file', async ({ page }) => {
  await page.setViewportSize({ width: 1560, height: 920 });
  await installAcpMock(page, { conversations: [diffSnapshot({
    plan: [{ content: '核对输入', priority: 'high', status: 'completed' }],
  })] });
  await openWorkbench(page);
  const main = page.locator('[data-acp-main]');
  const plan = main.locator('[data-acp-plan]');
  const input = main.locator('[data-acp-input-wrap] textarea');
  await input.fill('保留这段草稿');
  await plan.locator('summary').click();
  await expect(plan).toHaveAttribute('open', '');
  const drawer = await openFileDrawer(page, 'C:/work/src/math.ts');
  await expect(drawer).toBeFocused();
  await expect(main).toBeHidden();
  await input.evaluate(node => node.focus());
  await expect(drawer).toBeFocused();
  await page.keyboard.press('Escape');
  const file = page.locator('[data-acp-inspector-file="C:/work/src/math.ts"]');
  await expect(file).toBeFocused();
  await expect(plan).toBeVisible();
  await expect(plan).toHaveAttribute('open', '');
  await expect(input).toHaveValue('保留这段草稿');
  await file.press('Enter');
  await drawer.locator('[data-acp-diff-drawer-close]').click();
  await expect(input).toBeFocused();
});

test('locating a step from a review reveals the conversation even with a docked inspector', async ({ page }) => {
  await page.setViewportSize({ width: 1560, height: 920 });
  await installAcpMock(page, { conversations: [diffSnapshot()] });
  await openWorkbench(page);
  const drawer = await openFileDrawer(page, 'C:/work/src/math.ts');
  await drawer.getByRole('button', { name: '定位到步骤', exact: true }).first().click();
  await expect(drawer).toHaveCount(0);
  await expect(page.locator('[data-acp-inspector]')).toHaveAttribute('data-mode', 'overview');
  await expect(page.locator('[data-acp-main]')).toBeVisible();
  await expect(page.getByRole('log').locator(':focus')).toHaveCount(1);
});

function intersects(a: { x: number; y: number; width: number; height: number }, b: { x: number; y: number; width: number; height: number }) {
  return a.x < b.x + b.width && b.x < a.x + a.width && a.y < b.y + b.height && b.y < a.y + a.height;
}

test('the focused diff keeps the filename, Back and Close accessible across small panes without hover jumps', async ({ page }) => {
  await page.setViewportSize({ width: 1920, height: 640 });
  await installAcpMock(page, REVIEW_MOCK);
  await openWorkbench(page);
  const drawer = await openFileDrawer(page, 'C:/work/src/values.ts');
  const body = page.locator('[data-acp-body="a1"]');
  const toolbar = drawer.locator('[data-acp-diff-toolbar]');
  const code = drawer.locator('[data-op]').first();
  await expect(drawer.locator('[data-diff-hunk-group]')).toHaveCount(2);
  const before = (await code.boundingBox())!.y;
  await drawer.locator('[data-diff-wrap]').hover();
  expect((await code.boundingBox())!.y).toBe(before);
  // A resize can cross both breakpoints in a single paint, before ResizeObserver runs.
  const overflow = await body.evaluate(node => {
    node.style.maxWidth = '320px';
    const bar = node.querySelector<HTMLElement>('[data-acp-diff-toolbar]')!;
    return bar.scrollWidth - bar.clientWidth;
  });
  expect(overflow).toBeLessThanOrEqual(1);
  await page.setViewportSize({ width: 720, height: 480 });
  await expect.poll(() => toolbar.evaluate(node => node.scrollWidth - node.clientWidth)).toBeLessThanOrEqual(1);
  await expect(drawer.locator('[data-acp-diff-toolbar-path] strong')).toHaveText('values.ts');
  for (const selector of ['[data-acp-inspector-back]', '[data-acp-diff-toolbar-path] strong',
    '[data-acp-diff-drawer-twiglane]', '[data-acp-diff-drawer-more]', '[data-acp-diff-drawer-close]']) {
    const item = drawer.locator(selector);
    await expect(item).toBeInViewport({ ratio: 1 });
    expect(await item.evaluate(node => {
      const rect = node.getBoundingClientRect();
      return node.contains(document.elementFromPoint(rect.left + rect.width / 2, rect.top + rect.height / 2));
    })).toBe(true);
  }
  const more = drawer.locator('[data-acp-diff-drawer-more]');
  await more.press('Enter');
  const keep = drawer.locator('[data-diff-file-keep]');
  await expect(keep).toBeInViewport({ ratio: 1 });
  await keep.press('Escape');
  await expect(more).toBeFocused();
  await more.press('Enter');
  await keep.click();
  await expect(drawer.locator('[data-diff-reviewed]')).toHaveAttribute('data-diff-reviewed', '2/2');
  await expect(more).toBeFocused();
  expect(await page.evaluate(() => (window as any).__acpTest.hunkReverts)).toEqual([]);
  await drawer.locator('[data-acp-diff-drawer-close]').click();
  await expect(drawer).toHaveCount(0);
});

test('the file tabs distinguish matching names and follow the keyboard and toolbar across a narrow review', async ({ page }) => {
  await page.setViewportSize({ width: 720, height: 540 });
  const paths = Array.from({ length: 12 }, (_, i) => 'C:/work/src/module-' + i + '/index.ts');
  await installAcpMock(page, { conversations: [diffSnapshot({
    timeline: [
      agentMessage('u1', '核对目录中的入口。', { role: 'user' }),
      ...paths.map((path, i) => toolItem('file-' + i, {
        title: '核对 ' + path, toolKind: 'edit', status: 'completed', turnId: 'turn-1',
        content: [{ type: 'diff', path, oldText: 'before', newText: 'after' }],
        locations: [{ path, line: 1 }],
      })),
    ],
  })] });
  await openWorkbench(page);
  const drawer = await openFileDrawer(page, paths[0]);
  const strip = drawer.locator('[data-acp-diff-file-strip]');
  const tabs = strip.getByRole('tab');
  await expect(tabs).toHaveCount(12);
  await expect(tabs.first()).toContainText('module-0/index.ts');
  await expect(tabs.last()).toContainText('module-11/index.ts');
  await expect(drawer.locator('[data-diff-hunk-nav]')).toHaveCount(0);
  await tabs.first().press('End');
  await expect(tabs.last()).toBeFocused();
  await expect(tabs.last()).toHaveAttribute('aria-selected', 'true');
  await expect(tabs.last()).toBeInViewport({ ratio: 1 });
  await tabs.last().press('ArrowLeft');
  await expect(tabs.nth(10)).toBeFocused();
  await tabs.nth(10).press('Home');
  await expect(tabs.first()).toBeFocused();
  const next = drawer.locator('[data-acp-diff-drawer-next]');
  for (let i = 1; i < 8; i++) await next.click();
  await expect(tabs.nth(7)).toHaveAttribute('aria-selected', 'true');
  await expect(tabs.nth(7)).toBeInViewport({ ratio: 1 });
  await expect(next).toBeFocused();
  expect(await drawer.evaluate(node => node.scrollWidth - node.clientWidth)).toBeLessThanOrEqual(1);
});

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

test('a pending hunk revert blocks repeat and competing actions and recovers after a conflict', async ({ page }) => {
  await installAcpMock(page, REVIEW_MOCK);
  await openWorkbench(page);
  const drawer = await openFileDrawer(page, 'C:/work/src/values.ts');
  await page.evaluate(() => {
    const win = window as any;
    const invoke = win.__TAURI_INTERNALS__.invoke;
    win.revertCalls = 0;
    win.__TAURI_INTERNALS__.invoke = async (command: string, args: any) => {
      if (command !== 'acp_revert_hunk' || ++win.revertCalls !== 1) return invoke(command, args);
      await new Promise<void>(resolve => { win.finishRevert = resolve; });
      return { status: 'conflict', reason: 'file_changed', path: args.path, undoId: null };
    };
  });
  const reject = drawer.locator('[data-diff-hunk-reject]');
  await reject.first().click();
  await expect(reject.first()).toHaveAttribute('aria-busy', 'true');
  await expect(reject.last()).toBeDisabled();
  await expect(drawer.locator('[data-diff-hunk-keep]').first()).toBeDisabled();
  await reject.first().press('Enter');
  await reject.last().press('Enter');
  await drawer.locator('[data-acp-diff-drawer-more]').click();
  await expect(drawer.locator('[data-diff-file-keep]')).toBeDisabled();
  await expect(drawer.locator('[data-acp-diff-drawer-revert-file]')).toBeDisabled();
  await expect(drawer.locator('[data-acp-diff-scope-reject]')).toBeDisabled();
  await page.keyboard.press('Escape');
  await expect(drawer.locator('[data-acp-diff-drawer-more]')).toBeFocused();
  expect(await page.evaluate(() => (window as any).revertCalls)).toBe(1);
  await page.evaluate(() => (window as any).finishRevert());
  await expect(drawer.locator('[data-acp-diff-drawer-error]')).toContainText('未写入任何内容');
  await expect(reject.first()).toBeEnabled();
  await reject.first().click();
  await expect.poll(() => page.evaluate(() => (window as any).__acpTest.hunkReverts.length)).toBe(1);
  await expect(drawer.locator('[data-acp-diff-drawer-error]')).toHaveCount(0);
});

test.describe('touch review', () => {
  test.use({ hasTouch: true, isMobile: true });
  test('a virtualized review keeps the last line number legible and can reopen a comment beyond the first page', freshPage('touch context options'), async ({ page }) => {
    await page.setViewportSize({ width: 720, height: 480 });
    const path = 'C:/work/src/values.ts';
    const currentText = Array.from({ length: 520 }, (_, i) => 'export const value' + (i + 1) + ' = 1;').join('\n') + '\n';
    await installAcpMock(page, {
      ...REVIEW_MOCK,
      reviewFiles: { [path]: { baseText: '', currentText } },
    });
    await openWorkbench(page);
    const drawer = await openFileDrawer(page, path);
    const rows = drawer.locator('[data-virtualized]').first();
    await drawer.locator('[data-diff-more]').click();
    await rows.evaluate(node => { node.scrollTop = node.scrollHeight; });
    const add = drawer.locator('[data-diff-comment-add][data-line="520"]');
    const gap = await add.evaluate(node => {
      const range = document.createRange();
      range.selectNodeContents(node.parentElement!.firstChild!);
      return range.getBoundingClientRect().left - node.querySelector('svg')!.getBoundingClientRect().right;
    });
    expect(gap).toBeGreaterThanOrEqual(0);
    await add.tap();
    const input = drawer.locator('[data-diff-comment-input]');
    await input.fill('核对最后一行');
    await input.press('Control+Enter');
    await drawer.locator('[data-acp-diff-drawer-close]').click();
    await openFileDrawer(page, path);
    const note = drawer.locator('[data-diff-comment-card]').filter({ hasText: '核对最后一行' });
    for (let i = 0; i < 2; i += 1) {
      await rows.evaluate(node => { node.scrollTop = 0; });
      await expect(note).toHaveCount(0);
      await drawer.locator('[data-acp-diff-comments-toggle]').tap();
      await drawer.locator('[data-acp-diff-comments-list]').getByRole('button').first().tap();
      await expect(note).toBeFocused();
      await expect(note).toBeInViewport({ ratio: 1 });
    }
  });

  test('line comments stay reachable without hover in a short split pane', freshPage('touch context options'), async ({ page }) => {
    await page.setViewportSize({ width: 720, height: 480 });
    await installAcpMock(page, REVIEW_MOCK);
    await openWorkbench(page);
    const drawer = await openFileDrawer(page, 'C:/work/src/values.ts');
    await page.locator('[data-acp-body="a1"]').evaluate(node => { node.style.maxWidth = '320px'; });
    for (const side of ['old', 'new']) {
      const add = drawer.locator('[data-diff-comment-add][data-side="' + side + '"][data-line="2"]');
      await expect(add).toHaveCSS('opacity', '1');
      await add.tap();
      const input = drawer.locator('[data-diff-comment-input]');
      await expect(input).toBeFocused();
      await input.fill('核对第 2 行 ' + side);
      const save = drawer.locator('[data-diff-comment-save]');
      await expect(save).toBeInViewport({ ratio: 1 });
      await save.tap();
      await expect(drawer.locator('[data-diff-comment-card]').filter({ hasText: side })).toBeInViewport({ ratio: 1 });
    }
    await drawer.locator('[data-acp-diff-comments-toggle]').tap();
    const list = drawer.locator('[data-acp-diff-comments-list]');
    await expect(list).toContainText('旧版第 2 行');
    const content = drawer.locator('[data-acp-diff-content]');
    expect((await content.boundingBox())!.height).toBeGreaterThan(130);
    const clear = drawer.locator('[data-acp-diff-comments-clear]');
    await clear.tap();
    await expect(drawer.locator('[data-diff-comment-card]')).toHaveCount(2);
    await expect(clear).toHaveAttribute('data-confirming', '');
    await clear.tap();
    await expect(drawer.locator('[data-diff-comment-card]')).toHaveCount(0);
  });
});

test('a review comment reopens its scope, folded change and original line without discarding drafts', async ({ page }) => {
  const path = 'C:/work/src/values.ts';
  await page.setViewportSize({ width: 720, height: 480 });
  await installAcpMock(page, {
    ...REVIEW_MOCK,
    worktreeChanges: { available: true, reason: null, branch: 'main', truncated: false,
      files: [{ path, oldPath: null, status: 'modify', staged: false, unstaged: true, additions: 2, deletions: 1 }] },
    worktreeDiffs: { [path]: { path, oldPath: null, change: 'modify', oldText: REVIEW_OLD, newText: REVIEW_NEW, isBinary: false, truncated: false } },
  });
  await openWorkbench(page);
  const drawer = await openFileDrawer(page, path);
  async function start(line: number, body: string) {
    const add = drawer.locator('[data-diff-comment-add][data-side="new"][data-line="' + line + '"]');
    await add.focus();
    await add.press('Enter');
    const input = drawer.locator('[data-diff-comment-input]');
    await input.fill(body);
    return input;
  }
  await (await start(2, '核对常量')).press('Control+Enter');
  const first = drawer.locator('[data-diff-hunk-group="0"]');
  await first.locator('[data-diff-hunk-keep]').click();
  await drawer.locator('[data-diff-skip-expand]').first().click();
  await (await start(6, '核对上下文')).press('Control+Enter');
  await drawer.locator('[data-acp-diff-drawer-scope="worktree"]').click();
  await expect(drawer.locator('[data-diff-hunk-group]')).toHaveCount(2);
  const unsaved = await start(11, '保留我未保存的意见');
  const toggle = drawer.locator('[data-acp-diff-comments-toggle]');
  for (const note of ['核对常量', '核对上下文']) {
    await toggle.click();
    const preview = drawer.locator('[data-acp-diff-comments-list] li').filter({ hasText: note });
    await preview.getByRole('button').first().press('Enter');
    await expect(toggle).toHaveAttribute('aria-expanded', 'false');
    await expect(drawer.locator('[data-acp-diff-drawer-scope="all"]')).toHaveAttribute('aria-pressed', 'true');
    const card = drawer.locator('[data-diff-comment-card]').filter({ hasText: note });
    await expect(card).toBeFocused();
    await expect(card).toBeInViewport({ ratio: 1 });
    await expect(first).toHaveAttribute('data-kept', 'true');
  }
  await drawer.locator('[data-acp-diff-drawer-scope="worktree"]').click();
  await expect(unsaved).toHaveValue('保留我未保存的意见');
  await expect(page.locator('[data-acp-input-wrap] textarea')).toHaveValue('');
});

test('switching comment lines and reopening the drawer preserves unsaved text', async ({ page }) => {
  await installAcpMock(page, REVIEW_MOCK);
  await openWorkbench(page);
  const drawer = await openFileDrawer(page, 'C:/work/src/values.ts');
  await expect(drawer.locator('[data-acp-diff-net]')).toBeVisible();
  const add = async (index: number) => {
    const row = drawer.locator(`[data-diff-hunk-group="${index}"] [data-op="insert"]`).first();
    await row.hover();
    await row.locator('[data-diff-comment-add]').first().click();
  };
  await add(0);
  const input = drawer.locator('[data-diff-comment-input]');
  await input.fill('first unsaved note');
  await add(1);
  await input.fill('second unsaved note');
  await add(0);
  await expect(input).toHaveValue('first unsaved note');
  await input.fill('last note');
  await drawer.locator('[data-acp-diff-drawer-close]').click();
  await expect(drawer).toHaveCount(0);
  const file = page.locator('[data-acp-inspector-file="C:/work/src/values.ts"]');
  if (!(await file.isVisible())) await page.locator('[data-tool="inspector"]').click();
  await file.click();
  await expect(drawer.locator('[data-acp-diff-net]')).toBeVisible();
  await expect(input).toHaveValue('last note');
});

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

test('composer revalidates all review files before sending and blocks relocated or replaced draft lines', async ({ page }) => {
  const first = 'C:/work/src/values.ts';
  const second = 'C:/work/src/other.ts';
  const initial = reviewSnapshot();
  const other = toolItem('edit-other', {
    title: '编辑 other.ts', toolKind: 'edit', status: 'completed', turnId: 'turn-1',
    content: [{ type: 'diff', path: second, oldText: REVIEW_OLD, newText: REVIEW_NEW }],
    locations: [{ path: second, line: 2 }],
  });
  await installAcpMock(page, {
    ...REVIEW_MOCK,
    conversations: [{ ...initial, timeline: [...initial.timeline.slice(0, -1), other, initial.timeline.at(-1)] }],
    checkpoints: { ...REVIEW_MOCK.checkpoints,
      items: [{ ...REVIEW_MOCK.checkpoints.items[0], changedFiles: 2, paths: [first, second] }] },
    reviewFiles: { ...REVIEW_MOCK.reviewFiles, [second]: { baseText: REVIEW_OLD, currentText: REVIEW_NEW } },
  });
  await openWorkbench(page);
  const composer = page.locator('[data-acp-input-wrap] textarea');
  await composer.fill('keep my introduction');
  const drawer = await openFileDrawer(page, first);
  const add = async (body: string) => {
    const row = drawer.locator('[data-diff-hunk-group="0"] [data-op="insert"]').first();
    await row.hover();
    await row.locator('[data-diff-comment-add]').click();
    await drawer.locator('[data-diff-comment-input]').fill(body);
    await drawer.locator('[data-diff-comment-save]').click();
  };
  await add('first note');
  await drawer.locator('[data-acp-diff-drawer-next]').click();
  await expect(drawer).toContainText('other.ts');
  await add('second note');
  await expect(drawer.locator('[data-diff-file-comment-count]')).toHaveAttribute('data-diff-file-comment-count', '1');
  await drawer.locator('[data-acp-diff-comments-toggle]').click();
  await drawer.locator('[data-acp-diff-comments-list] li').filter({ hasText: 'first note' }).getByRole('button').first().click();
  await expect(drawer.locator('[data-diff-comment-card]').filter({ hasText: 'first note' })).toBeFocused();
  await drawer.locator('[data-acp-diff-comments-send]').click();
  await expect(composer).toHaveValue(/first note[\s\S]*second note/);
  await drawer.locator('[data-acp-diff-drawer-close]').click();
  await page.evaluate(path => {
    const host = (window as any).__acpTest;
    host.reviewQueries.length = 0;
    host.reviewFiles[path].currentText = '// added\n' + host.reviewFiles[path].currentText;
  }, first);
  await composer.press('Enter');
  const remove = page.locator('[data-acp-remove-review]');
  await expect(remove).toBeVisible();
  expect(await page.evaluate(() => (window as any).__acpTest.reviewQueries.map((q: string[]) => q[2]))).toEqual([first, second]);
  await expect(composer).toHaveValue(/src\/values.ts:2/);
  // Regenerate the block from the new positions while viewing the other file.
  const otherFile = page.locator('[data-acp-inspector-file="C:/work/src/other.ts"]');
  if (!(await otherFile.isVisible())) await page.locator('[data-tool="inspector"]').click();
  await otherFile.click();
  await drawer.locator('[data-acp-diff-comments-send]').click();
  await expect(composer).toHaveValue(/src\/values.ts:3/);
  await drawer.locator('[data-acp-diff-drawer-close]').click();
  await expect(remove).toHaveCount(0);
  await page.evaluate(path => {
    (window as any).__acpTest.reviewQueries.length = 0;
    (window as any).__acpTest.reviewFiles[path].currentText = 'replacement';
    (window as any).__acpSessionState('a1', { seq: 2, state: 'running' });
  }, first);
  await expect(page.locator('[data-acp-actions] button').filter({ hasText: /停止/ }).first()).toBeVisible();
  await composer.press('Enter');
  await expect(remove).toBeVisible();
  await expect(page.locator('[data-acp-queue]')).toHaveCount(0);
  expect(await page.evaluate(() => (window as any).__acpTest.reviewQueries.map((q: string[]) => q[2]))).toEqual([first, second]);
  expect(await page.evaluate(() => (window as any).__acpTest.prompts)).toEqual([]);
  await remove.click();
  await expect(composer).toHaveValue(/^keep my introduction\s*$/);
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

test('worktree scope supports hunk revert, refreshes on focus and virtualizes large diffs', async ({ page }) => {
  const pageErrors: string[] = [];
  page.on('pageerror', (err) => pageErrors.push(err.message));

  const largeOld = null;
  const largeNew = Array.from({ length: 160 }, (_, i) => `export const line_${i + 1} = ${i + 1};`).join('\n') + '\n';

  await installAcpMock(page, {
    conversations: [
      diffSnapshot({
        timeline: [
          { kind: 'message', id: 'u1', role: 'user', text: '更新大文件与工作区', truncated: false, turnId: 'turn-1', subagent: null },
          {
            kind: 'tool',
            id: 'tool-large',
            callId: 'call-large',
            title: 'edit src/large.ts',
            toolKind: 'edit',
            status: 'completed',
            content: [{
              type: 'diff',
              path: 'C:/work/src/large.ts',
              oldText: largeOld,
              newText: largeNew,
              truncated: false,
              change: 'modify',
              oldPath: null,
              isBinary: false,
              partial: false,
            }],
            locations: [{ path: 'C:/work/src/large.ts', line: 1 }],
            rawInput: null,
            capabilities: [],
            turnId: 'turn-1',
            subagent: null,
            permission: null,
          },
          { kind: 'turn', id: 'turn-end-1', turnId: 'turn-1', reason: 'end_turn' },
        ],
      }),
    ],
    worktreeChanges: {
      available: true,
      reason: null,
      branch: 'main',
      files: [{ path: 'C:/work/src/values.ts', oldPath: null, status: 'modify', staged: false, unstaged: true, additions: 2, deletions: 1 }],
      truncated: false,
    },
    worktreeDiffs: {
      'C:/work/src/values.ts': {
        path: 'C:/work/src/values.ts',
        oldPath: null,
        change: 'modify',
        oldText: REVIEW_OLD,
        newText: REVIEW_NEW,
        isBinary: false,
        truncated: false,
      },
    },
    reviewFiles: {
      'C:/work/src/large.ts': { baseText: null, currentText: largeNew },
      'C:/work/src/values.ts': { baseText: REVIEW_OLD, currentText: REVIEW_NEW },
    },
  });
  await openWorkbench(page);

  await page.locator('[data-tool="inspector"]').click();
  const inspector = page.locator('[data-acp-inspector]');
  await expect(inspector).toBeVisible();

  // 1. Large diff (>120 rows, non-hunkReview tool diff) virtualizes rows cleanly.
  await inspector.locator('[data-acp-inspector-file="C:/work/src/large.ts"]').click();
  const drawer = page.locator('[data-acp-diff-drawer]');
  await expect(drawer.locator('[data-content="diff"] [data-virtualized="true"]')).toBeVisible();

  // 2. Switch to Worktree scope: supports hunk review (keep, reject/revert) without legacy Git stage/unstage delivery actions.
  await drawer.locator('[data-acp-diff-drawer-scope="worktree"]').click();
  await expect(drawer.locator('[data-diff-hunk-group]')).toHaveCount(2);
  const firstHunk = drawer.locator('[data-diff-hunk-group="0"]');
  await expect(firstHunk.locator('[data-diff-hunk-stage]')).toHaveCount(0);
  await firstHunk.locator('[data-diff-hunk-reject]').click();
  await expect.poll(() => page.evaluate(() => (window as any).__acpTest.hunkReverts.length)).toBe(1);

  // 3. Window focus triggers debounced external-edit worktree auto-refresh.
  await drawer.locator('[data-acp-inspector-back]').click();
  const beforeQueries = await page.evaluate(() => (window as any).__acpTest.worktreeQueries.length);
  await page.evaluate(() => window.dispatchEvent(new Event('focus')));
  await expect.poll(() => page.evaluate(() => (window as any).__acpTest.worktreeQueries.length)).toBeGreaterThan(beforeQueries);

  expect(pageErrors).toEqual([]);
});

test('R3: worktree auto-refresh respects remote/non-Git boundaries and preserves/reloads fallback worktree diffs', freshPage('page.clock'), async ({ page }) => {
  await page.clock.install();
  const pageErrors: string[] = [];
  page.on('pageerror', (err) => pageErrors.push(err.message));

  await installAcpMock(page, {
    conversations: [
      snapshot({
        id: 'wt-local',
        directory: 'C:/work',
        info: { title: '本地工作树', updatedAt: null, usage: null },
      }),
      snapshot({
        id: 'wt-remote',
        directory: '/srv/app',
        transport: { target: 'remote', targetId: 'ssh-box', targetLabel: 'ssh-box' },
        info: { title: '远端 SSH 会话', updatedAt: null, usage: null },
      }),
      diffSnapshot({
        id: 'wt-nongit',
        directory: 'C:/scratch',
        info: { title: '非 Git 目录', updatedAt: null, usage: null },
      }),
    ],
    worktreeChanges: {
      'wt-local': {
        available: true,
        reason: null,
        branch: 'main',
        files: [{ path: 'C:/work/src/fallback.ts', oldPath: null, status: 'modify', staged: false, unstaged: true, additions: 1, deletions: 1 }],
        truncated: false,
      },
      'wt-remote': {
        available: true,
        reason: null,
        branch: 'main',
        files: [{ path: '/srv/app/index.ts', oldPath: null, status: 'modify', staged: false, unstaged: true, additions: 1, deletions: 0 }],
        truncated: false,
      },
      'wt-nongit': {
        available: false,
        reason: 'not_git_repo',
        branch: null,
        files: [],
        truncated: false,
      },
    },
    worktreeDiffs: {
      'C:/work/src/fallback.ts': {
        path: 'C:/work/src/fallback.ts',
        oldPath: null,
        change: 'modify',
        oldText: 'export const version = 1;\n',
        newText: 'export const version = 2;\n',
        isBinary: false,
        truncated: false,
      },
    },
  });
  await openWorkbench(page);
  // Force acp_review_file_diff for fallback.ts to report unavailable ('read_failed') so AcpDiffDrawer
  // exercises the fallback worktreeFileDiffs rendering and reload path.
  await page.evaluate(() => {
    const internals = (window as any).__TAURI_INTERNALS__;
    const orig = internals.invoke;
    internals.invoke = async (cmd: string, args: any) => {
      if (cmd === 'acp_review_file_diff' && args?.path === 'C:/work/src/fallback.ts') {
        return { available: false, reason: 'read_failed', path: args.path, baseText: null, currentText: null, baseRef: '', currentHash: '' };
      }
      return orig(cmd, args);
    };
  });

  // 1. Open fallback worktree diff on local Git session.
  await page.locator('[data-tool="inspector"]').click();
  const inspector = page.locator('[data-acp-inspector]');
  await expect(inspector).toBeVisible();
  await inspector.locator('[data-acp-inspector-file="C:/work/src/fallback.ts"]').click();
  const drawer = page.locator('[data-acp-diff-drawer]');
  await expect(drawer).toContainText('export const version = 2;');
  await expect.poll(() => page.evaluate(() => (window as any).__acpTest.worktreeDiffQueries.length)).toBe(1);

  // Trigger both window focus and 4.5s periodic poll while worktree changes are unchanged:
  // worktreeQueries refreshes silently, fallback diff stays visible (never wiped blank).
  const beforePollQueries = await page.evaluate(
    () => (window as any).__acpTest.worktreeQueries.filter((id: string) => id === 'wt-local').length,
  );
  await page.evaluate(() => window.dispatchEvent(new Event('focus')));
  await page.clock.fastForward(5_000);
  await expect.poll(
    () => page.evaluate(() => (window as any).__acpTest.worktreeQueries.filter((id: string) => id === 'wt-local').length),
  ).toBeGreaterThan(beforePollQueries);
  await expect(drawer).toContainText('export const version = 2;');
  expect(await page.evaluate(() => (window as any).__acpTest.worktreeDiffQueries.length)).toBe(1);

  // Manual refresh clears cached worktreeFileDiffs AND invalidates requestedWorktreeDiffRef so it reloads cleanly.
  await drawer.locator('button[aria-label*="刷新"], button[aria-label*="Refresh"]').click();
  await expect.poll(() => page.evaluate(() => (window as any).__acpTest.worktreeDiffQueries.length)).toBe(2);
  await expect(drawer).toContainText('export const version = 2;');

  // 2. Remote SSH session (transport.target === 'remote') must NOT auto-poll worktree on focus or 4.5s timer.
  await page.locator('[data-session-id="wt-remote"]').click();
  await expect(page.locator('[data-acp-body="wt-remote"]')).toBeVisible();
  await page.locator('[data-tool="inspector"]').click();
  await expect(page.locator('[data-acp-body="wt-remote"] [data-acp-inspector]')).toBeVisible();
  const remoteQueriesBefore = await page.evaluate(
    () => (window as any).__acpTest.worktreeQueries.filter((id: string) => id === 'wt-remote').length,
  );
  await page.evaluate(() => window.dispatchEvent(new Event('focus')));
  await page.clock.fastForward(10_000);
  const remoteQueriesAfter = await page.evaluate(
    () => (window as any).__acpTest.worktreeQueries.filter((id: string) => id === 'wt-remote').length,
  );
  expect(remoteQueriesAfter).toBe(remoteQueriesBefore);

  // 3. Non-Git local directory (reason: 'not_git_repo') stops auto-watching on focus and 4.5s timer.
  await page.locator('[data-session-id="wt-nongit"]').click();
  await expect(page.locator('[data-acp-body="wt-nongit"]')).toBeVisible();
  const nonGitInspector = page.locator('[data-acp-body="wt-nongit"] [data-acp-inspector]');
  if (!(await nonGitInspector.isVisible())) {
    await page.locator('[data-tool="inspector"]').click();
    await expect(nonGitInspector).toBeVisible();
  }
  await nonGitInspector.locator('[data-acp-inspector-scopes]').getByRole('radio', { name: /工作树|Git/i }).click();
  await expect(nonGitInspector.locator('[data-acp-worktree-unavailable="not_git_repo"]')).toBeVisible();
  const nonGitQueriesBefore = await page.evaluate(
    () => (window as any).__acpTest.worktreeQueries.filter((id: string) => id === 'wt-nongit').length,
  );
  await page.evaluate(() => window.dispatchEvent(new Event('focus')));
  await page.clock.fastForward(10_000);
  const nonGitQueriesAfter = await page.evaluate(
    () => (window as any).__acpTest.worktreeQueries.filter((id: string) => id === 'wt-nongit').length,
  );
  expect(nonGitQueriesAfter).toBe(nonGitQueriesBefore);

  expect(pageErrors).toEqual([]);
});

test('R3: worktree hunk-review netDiff reloads on manual refresh and changed auto-refresh, ignores unchanged silent polls, and never sticks worktreeLoading', freshPage('page.clock'), async ({ page }) => {
  await page.clock.install();
  const pageErrors: string[] = [];
  page.on('pageerror', (err) => pageErrors.push(err.message));

  const targetPath = 'C:/work/src/live.ts';
  await installAcpMock(page, {
    conversations: [
      snapshot({
        id: 'wt-review',
        directory: 'C:/work',
        info: { title: '工作树审阅刷新', updatedAt: null, usage: null },
      }),
    ],
    worktreeChanges: {
      'wt-review': {
        available: true,
        reason: null,
        branch: 'main',
        files: [{ path: targetPath, oldPath: null, status: 'modify', staged: false, unstaged: true, additions: 1, deletions: 1 }],
        truncated: false,
      },
    },
    worktreeDiffs: {
      [targetPath]: {
        path: targetPath,
        oldPath: null,
        change: 'modify',
        oldText: 'export const n = 1;\n',
        newText: 'export const n = 2;\n',
        isBinary: false,
        truncated: false,
      },
    },
    reviewFiles: {
      [targetPath]: {
        baseText: 'export const n = 1;\n',
        currentText: 'export const n = 2;\n',
      },
    },
  });
  await openWorkbench(page);

  await page.evaluate((filePath) => {
    const internals = (window as any).__TAURI_INTERNALS__;
    const orig = internals.invoke;
    const ctrl = {
      files: [{ path: filePath, oldPath: null, status: 'modify', staged: false, unstaged: true, additions: 1, deletions: 1 }],
      holdNext: false,
      releaseHeld: null as null | (() => void),
    };
    (window as any).__wtCtrl = ctrl;
    internals.invoke = async (cmd: string, args: any) => {
      if (cmd === 'acp_worktree_changes' && args?.sessionId === 'wt-review') {
        (window as any).__acpTest.worktreeQueries.push(args.sessionId);
        const snapshotResult = {
          available: true,
          reason: null,
          branch: 'main',
          files: ctrl.files.map((f) => ({ ...f })),
          truncated: false,
        };
        if (ctrl.holdNext) {
          ctrl.holdNext = false;
          await new Promise<void>((resolve) => {
            ctrl.releaseHeld = resolve;
          });
        }
        return snapshotResult;
      }
      return orig(cmd, args);
    };
  }, targetPath);

  // 1. Open worktree file diff in hunk-review mode (netDiff via acp_review_file_diff).
  await page.locator('[data-tool="inspector"]').click();
  const inspector = page.locator('[data-acp-inspector]');
  await expect(inspector).toBeVisible();
  await inspector.locator(`[data-acp-inspector-file="${targetPath}"]`).click();
  const drawer = page.locator('[data-acp-diff-drawer]');
  await expect(drawer.locator('[data-acp-diff-net]')).toBeVisible();
  await expect(drawer).toContainText('export const n = 2;');
  const reviewCount = () => page.evaluate(
    (p) => (window as any).__acpTest.reviewQueries.filter((q: string[]) => q[1] === 'worktree' && q[2] === p).length,
    targetPath,
  );
  await expect.poll(reviewCount).toBe(1);

  // 2. Unchanged silent auto-refresh (focus + 4.5s poll) must NOT redundantly reload acp_review_file_diff.
  const queriesBeforeSilent = await page.evaluate(() => (window as any).__acpTest.worktreeQueries.length);
  await page.evaluate(() => window.dispatchEvent(new Event('focus')));
  await page.clock.fastForward(5_000);
  await expect.poll(() => page.evaluate(() => (window as any).__acpTest.worktreeQueries.length)).toBeGreaterThan(queriesBeforeSilent);
  expect(await reviewCount()).toBe(1);

  // 3. Manual [data-acp-worktree-refresh] reloads acp_review_file_diff even when file stats stay unchanged.
  await page.evaluate((p) => {
    (window as any).__acpTest.reviewFiles[p].currentText = 'export const n = 3;\n';
  }, targetPath);
  const refreshBtn = drawer.locator('[data-acp-worktree-refresh]');
  await expect(refreshBtn).toBeEnabled();
  await refreshBtn.click();
  await expect.poll(reviewCount).toBe(2);
  await expect(drawer).toContainText('export const n = 3;');

  // 4. Changed worktree auto-refresh (external edit changes stats) reloads acp_review_file_diff automatically.
  await page.evaluate((p) => {
    (window as any).__acpTest.reviewFiles[p].currentText = 'export const n = 4;\nexport const m = 5;\n';
    (window as any).__wtCtrl.files[0].additions = 2;
  }, targetPath);
  await page.evaluate(() => window.dispatchEvent(new Event('focus')));
  await page.clock.fastForward(350);
  await expect.poll(reviewCount).toBe(3);
  await expect(drawer).toContainText('export const m = 5;');

  // 5. Silent poll superseding an in-flight manual refresh clears worktreeLoading and preserves forced diff reload.
  await page.evaluate((p) => {
    (window as any).__acpTest.reviewFiles[p].currentText = 'export const n = 6;\nexport const m = 5;\n';
    (window as any).__wtCtrl.holdNext = true;
  }, targetPath);
  await refreshBtn.click();
  await expect(refreshBtn).toBeDisabled();
  // Fire the 4.5s silent poll while the manual refresh is still in flight.
  await page.clock.fastForward(4_600);
  await expect(refreshBtn).toBeEnabled();
  await expect.poll(reviewCount).toBe(4);
  await expect(drawer).toContainText('export const n = 6;');
  // Release the superseded manual refresh and ensure button stays enabled without errors.
  await page.evaluate(() => {
    (window as any).__wtCtrl.releaseHeld?.();
  });
  await expect(refreshBtn).toBeEnabled();

  expect(pageErrors).toEqual([]);
});

test('numbers pressed during review never answer a permission hidden behind it', async ({ page }) => {
  const permission = {
    requestId: 'read-changes',
    subject: 'git status',
    description: '',
    options: [
      { optionId: 'allow-once', name: '允许一次', kind: 'allow_once' },
      { optionId: 'reject', name: '拒绝', kind: 'reject_once' },
    ],
    outcome: null,
  };
  const conversation = diffSnapshot();
  await installAcpMock(page, {
    conversations: [{
      ...conversation,
      state: 'waiting_permission',
      pending: [permission.requestId],
      timeline: [...conversation.timeline, toolItem('read', { title: '读取改动', toolKind: 'execute', status: 'pending', permission })],
    }],
  });
  await openWorkbench(page);
  const dock = page.locator('[data-acp-ask-dock="expanded"]');
  await expect(dock).toBeVisible();
  const drawer = await openFileDrawer(page, 'C:/work/src/math.ts');
  await expect(drawer).toBeFocused();
  const answers = () => page.evaluate(() => (window as any).__acpTest.answers);
  await page.keyboard.press('1');
  await page.keyboard.press('2');
  expect(await answers()).toEqual([]);
  await drawer.locator('[data-acp-diff-drawer-close]').click();
  await expect(dock).toBeVisible();
  await expect(dock.locator(':focus')).toHaveCount(1);
  await openFileDrawer(page, 'C:/work/src/math.ts');
  await page.keyboard.press('Control+.');
  await expect(drawer).toHaveCount(0);
  await expect(dock.locator(':focus')).toHaveCount(1);
  expect(await answers()).toEqual([]);
  await page.keyboard.press('1');
  await expect.poll(answers).toEqual([['a1', 'read-changes', 'allow-once']]);
});

test('starting a conversation search while reviewing a file reveals the match in the timeline', async ({ page }) => {
  await installAcpMock(page, { conversations: [diffSnapshot()] });
  await openWorkbench(page);
  const drawer = await openFileDrawer(page, 'C:/work/src/math.ts');
  await expect(drawer).toBeFocused();
  await page.keyboard.press('Control+Shift+F');
  const query = page.locator('[role="search"][data-find-mode]').getByRole('searchbox');
  await expect(query).toBeFocused();
  await query.fill('加固');
  await expect(page.locator('[data-acp-main] mark[data-find-current="true"]').first()).toBeVisible();
  await expect(drawer).toHaveCount(0);
});
