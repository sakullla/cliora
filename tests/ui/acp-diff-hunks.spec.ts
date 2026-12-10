import { type Locator, type Page } from '@playwright/test';
import { expect, test } from './sharedPage';
import { agentMessage, installAcpMock, openWorkbench, snapshot, toolItem } from './acpMock';

/**
 * R1/R2 (T1): hunk-level reject/keep on the checkpoint-net diff of the Diff drawer,
 * the "已回退 · 撤销" toast after every revert, conflict handling, and the absence of
 * hunk actions on SSH and endpoint sessions. The host is the synthetic mock: these
 * assertions cover Cliora's own wiring, not a native platform.
 */

const panelOf = (page: Page, id = 'a1') => page.locator(`[data-acp="true"][data-pane-session="${id}"]`);
const testState = (page: Page) => page.evaluate(() => (window as any).__acpTest);

const BASE = 'line 1\nline 2\nline 3\nline 4\nline 5\nline 6\nline 7\nline 8\nline 9\nline 10\n';
const CURRENT = 'line 1\nline 2 edited\nline 3\nline 4\nline 5\nline 6\nline 7\nline 8 edited\nline 9\nline 10\n';
const FIRST_REVERTED = 'line 1\nline 2\nline 3\nline 4\nline 5\nline 6\nline 7\nline 8 edited\nline 9\nline 10\n';

const userMessage = (id: string, text: string, turnId = 'turn-1') => ({
  kind: 'message' as const, id, role: 'user' as const, text, truncated: false, turnId, subagent: null,
});

function timeline() {
  return [
    userMessage('u1', '修改 app.ts'),
    toolItem('edit-1', {
      title: 'Edit src/app.ts',
      toolKind: 'edit',
      status: 'completed',
      content: [{ type: 'diff', path: 'src/app.ts', oldText: BASE, newText: CURRENT, truncated: false }],
    }),
    agentMessage('m1', '已修改 app.ts。'),
    { kind: 'turn' as const, id: 'turn-end-1', turnId: 'turn-1', reason: 'end_turn' as const },
  ];
}

const checkpoints = {
  available: true,
  reason: null,
  items: [{ turnId: 'turn-1', promptPreview: '修改 app.ts', createdAtMs: 1700000000000, changedFiles: 1, paths: ['src/app.ts'] }],
};

async function openDrawer(page: Page, id = 'a1') {
  const inspector = panelOf(page, id).locator('[data-acp-inspector]');
  if (!await inspector.isVisible()) await page.locator('[data-tool="inspector"]').click();
  await expect(inspector).toBeVisible();
  await inspector.locator('[data-acp-inspector-tab="changes"]').click();
  await inspector.locator('[data-acp-inspector-file="src/app.ts"]').click();
  const drawer = inspector.locator('[data-acp-diff-drawer]');
  await expect(drawer).toBeVisible();
  // Park the pointer away from the drawer so nothing is hovered by accident.
  await page.mouse.move(1, 1);
  return drawer;
}

async function reviewText(page: Page, path = 'src/app.ts') {
  return page.evaluate((target) => (window as any).__acpTest.reviewFiles[target]?.currentText ?? null, path);
}

async function hoverHunk(group: Locator) {
  await group.hover();
  await expect(group.locator('[data-diff-hunk-actions]')).toBeVisible();
}

test('R1/R2: local Git hunk reject rewrites one hunk, the undo toast restores it, keep folds it, and a conflict writes nothing', async ({ page }) => {
  await page.setViewportSize({ width: 1360, height: 860 });
  await installAcpMock(page, {
    interaction: 'acp',
    conversations: [snapshot({ id: 'a1', directory: 'C:/work/repo', timeline: timeline() as never })],
    checkpoints: { a1: checkpoints },
    reviewFiles: { 'src/app.ts': { baseText: BASE, currentText: CURRENT } },
  });
  await openWorkbench(page);
  const drawer = await openDrawer(page);

  // The drawer shows the checkpoint-net diff with two hunks.
  const net = drawer.locator('[data-acp-diff-net]');
  await expect(net).toBeVisible();
  const groups = net.locator('[data-diff-hunk-group]');
  await expect(groups).toHaveCount(2);
  expect((await testState(page)).reviewQueries[0]).toEqual(['a1', 'all', 'src/app.ts']);

  // R11: without hover or focus no hunk, file or scope action is shown.
  await expect(net.locator('[data-diff-hunk-reject]')).toHaveCount(2);
  for (const action of await net.locator('[data-diff-hunk-reject], [data-diff-hunk-keep]').all()) await expect(action).toBeHidden();
  await expect(drawer.locator('[data-diff-file-actions]')).toBeHidden();
  await expect(drawer.locator('[data-acp-diff-scope-actions]')).toBeHidden();

  // Keyboard focus on a hunk reveals its actions too.
  await groups.nth(1).focus();
  await expect(groups.nth(1).locator('[data-diff-hunk-reject]')).toBeVisible();
  await page.mouse.move(1, 1);

  // Reject the first hunk: only that hunk is written back, the diff refreshes to one hunk.
  await hoverHunk(groups.first());
  await groups.first().locator('[data-diff-hunk-reject]').click();
  await expect.poll(async () => (await testState(page)).hunkReverts.length).toBe(1);
  const sent = (await testState(page)).hunkReverts[0];
  expect(sent.hunk).toEqual({ oldStart: 2, oldCount: 1, newStart: 2, newCount: 1 });
  expect(sent.scope).toBe('all');
  await expect.poll(() => reviewText(page)).toBe(FIRST_REVERTED);
  await expect(groups).toHaveCount(1);
  await expect(drawer.locator('[data-acp-diff-drawer-stats]')).toContainText('+1');

  // A non-blocking toast offers the undo; clicking it restores the file and the diff.
  const toast = page.locator('.toast').filter({ has: page.locator('[data-toast-action]') });
  await expect(toast).toContainText('已回退');
  await toast.locator('[data-toast-action]').click();
  await expect.poll(async () => (await testState(page)).undos.length).toBe(1);
  await expect.poll(() => reviewText(page)).toBe(CURRENT);
  await expect(groups).toHaveCount(2);
  await expect(page.locator('.toast')).toContainText('已撤销回退');

  // Keep marks the hunk reviewed: it folds to "已保留" and nothing is written.
  await page.mouse.move(1, 1);
  await hoverHunk(groups.nth(1));
  await groups.nth(1).locator('[data-diff-hunk-keep]').click();
  await expect(net.locator('[data-diff-hunk-kept]')).toContainText('已保留');
  await expect(groups).toHaveCount(1);
  expect(await reviewText(page)).toBe(CURRENT);
  await expect.poll(() => page.evaluate(() => localStorage.getItem('cliora:acp-diff-kept') ?? '')).toContain('a1');

  // Conflict: the file changes outside Cliora after the review was shown; nothing is written.
  const external = 'line 1\nline 2 edited\nline 3\nline 4 outside\nline 5\nline 6\nline 7\nline 8 edited\nline 9\nline 10\n';
  await page.evaluate((text) => (window as any).__acpEditReviewFile('src/app.ts', text), external);
  await page.mouse.move(1, 1);
  await hoverHunk(groups.first());
  await groups.first().locator('[data-diff-hunk-reject]').click();
  await expect(drawer.locator('[data-acp-diff-drawer-error]')).toContainText('未写入任何内容');
  expect(await reviewText(page)).toBe(external);
  expect((await testState(page)).hunkReverts.at(-1).expectedHash).not.toContain('line 4 outside');

  // A running turn keeps the reject reachable only as a disabled entry with its reason.
  await page.evaluate(() => (window as any).__acpSessionState('a1', { state: 'running', seq: 40 }));
  const reverts = (await testState(page)).hunkReverts.length;
  await page.mouse.move(1, 1);
  await hoverHunk(groups.first());
  const blocked = groups.first().locator('[data-diff-hunk-reject]');
  await expect(blocked).toHaveAttribute('aria-disabled', 'true');
  await expect(blocked).toHaveAttribute('title', /轮次运行中/);
  // Playwright refuses to click an aria-disabled control; dispatch the click to prove it is inert.
  await blocked.dispatchEvent('click');
  await page.waitForTimeout(150); // deliberate: nothing may be sent within this window
  expect((await testState(page)).hunkReverts.length).toBe(reverts);
});

test('R2: a file reject from the drawer header keeps the existing dialog and ends with an undo toast', async ({ page }) => {
  await installAcpMock(page, {
    interaction: 'acp',
    conversations: [snapshot({ id: 'a1', directory: 'C:/work/repo', timeline: timeline() as never })],
    checkpoints: { a1: checkpoints },
    reviewFiles: { 'src/app.ts': { baseText: BASE, currentText: CURRENT } },
  });
  await openWorkbench(page);
  const drawer = await openDrawer(page);
  const net = drawer.locator('[data-acp-diff-net]');
  await expect(net.locator('[data-diff-hunk-group]')).toHaveCount(2);

  // Scope-wide actions sit in the drawer heading and appear on hover: "keep" marks every hunk.
  const scope = drawer.locator('[data-acp-diff-scope-actions]');
  await expect(scope).toBeHidden();
  await drawer.locator('[data-acp-diff-drawer-stats]').hover();
  await expect(scope).toBeVisible();
  await scope.locator('[data-acp-diff-scope-keep]').click();
  await expect(net.locator('[data-diff-hunk-kept]')).toHaveCount(2);
  expect(await reviewText(page)).toBe(CURRENT);

  // File-level keep lives in the diff header (appears on hover); file-level revert lives once in the drawer header (R6).
  const head = net.locator('[data-diff-file-actions]');
  await head.locator('..').hover();
  await expect(head).toBeVisible();
  await expect(head.locator('[data-diff-file-keep]')).toBeVisible();
  await expect(head.locator('[data-diff-file-reject]')).toHaveCount(0);
  await drawer.locator('[data-acp-diff-drawer-revert-file]').click();
  const dialog = page.locator('[data-acp-checkpoint-dialog]');
  await expect(dialog).toBeVisible();
  await dialog.locator('[data-acp-checkpoint-confirm]').click();
  await expect(dialog).toHaveCount(0);
  await expect.poll(async () => (await testState(page)).reverts).toEqual([['a1', 'turn-1', 'src/app.ts']]);
  await expect.poll(() => reviewText(page)).toBe(BASE);

  const toast = page.locator('.toast').filter({ has: page.locator('[data-toast-action]') });
  await expect(toast).toContainText('已回退');
  // Edited again after the revert: the undo is refused with its reason and the edit stays.
  await page.evaluate(() => (window as any).__acpEditReviewFile('src/app.ts', 'edited after revert\n'));
  await toast.locator('[data-toast-action]').click();
  await expect(page.locator('.toast[data-tone="warning"]')).toContainText('未撤销');
  expect(await reviewText(page)).toBe('edited after revert\n');
});

test('R1: SSH and endpoint sessions keep the tool diff without any hunk action', async ({ page }) => {
  await installAcpMock(page, {
    interaction: 'acp',
    conversations: [
      snapshot({
        id: 'r1',
        directory: '/home/dev/repo',
        timeline: timeline() as never,
        services: { kind: 'remote', fs: true, terminal: true, files: true, reason: null } as never,
        transport: { kind: 'sshStdio', target: 'remote', name: null, host: 'ssh-fixture', scheme: null, secure: null, auth: 'none', generation: 1, phase: 'ready', error: null },
      }),
      snapshot({
        id: 'e1',
        toolId: 'endpoint',
        directory: '',
        timeline: timeline() as never,
        services: { kind: 'endpoint', fs: false, terminal: false, files: false, reason: 'endpointTransportNoTargetAccess' },
        transport: { kind: 'websocket', target: 'endpoint', name: '网关', host: 'agent.example.com', scheme: 'wss', secure: true, auth: 'none', generation: 1, phase: 'ready', error: null },
      }),
    ],
    reviewFiles: { 'src/app.ts': { baseText: BASE, currentText: CURRENT } },
  });
  await openWorkbench(page);
  for (const id of ['r1', 'e1']) {
    await page.locator(`[role="tab"][data-session-id="${id}"]`).click();
    const drawer = await openDrawer(page, id);
    // The tool-reported diff stays, without net review or any reject/keep entry, even on hover.
    await expect(drawer.locator('[data-content="diff"]').first()).toBeVisible();
    await drawer.locator('[data-content="diff"]').first().hover();
    await expect(drawer.locator('[data-acp-diff-net]')).toHaveCount(0);
    await expect(drawer.locator('[data-diff-hunk-reject], [data-diff-hunk-keep], [data-diff-file-actions], [data-acp-diff-scope-actions]')).toHaveCount(0);
    await drawer.locator('[data-acp-diff-drawer-close]').click();
    await expect(drawer).toHaveCount(0);
  }
  expect((await testState(page)).hunkReverts).toEqual([]);
});

test('R1 / ADR-10: rejecting the sole hunk of a newly created file shows a reverted/deleted state and undo restores it', async ({ page }) => {
  const CREATED = 'export const created = 1;\nexport const second = 2;\n';
  const createdTimeline = [
    userMessage('u-create', '新建 src/created.ts'),
    toolItem('create-1', {
      title: 'Write src/created.ts',
      toolKind: 'edit',
      status: 'completed',
      content: [{ type: 'diff', path: 'src/created.ts', oldText: null, newText: CREATED, truncated: false }],
    }),
    agentMessage('m-create', '已新建 src/created.ts。'),
    { kind: 'turn' as const, id: 'turn-end-create', turnId: 'turn-1', reason: 'end_turn' as const },
  ];
  await page.setViewportSize({ width: 1360, height: 860 });
  await installAcpMock(page, {
    interaction: 'acp',
    conversations: [snapshot({ id: 'a1', directory: 'C:/work/repo', timeline: createdTimeline as never })],
    checkpoints: {
      a1: {
        available: true,
        reason: null,
        items: [{ turnId: 'turn-1', promptPreview: '新建 src/created.ts', createdAtMs: 1700000000000, changedFiles: 1, paths: ['src/created.ts'] }],
      },
    },
    reviewFiles: { 'src/created.ts': { baseText: null, currentText: CREATED } },
  });
  await openWorkbench(page);

  const inspector = panelOf(page, 'a1').locator('[data-acp-inspector]');
  if (!await inspector.isVisible()) await page.locator('[data-tool="inspector"]').click();
  await expect(inspector).toBeVisible();
  await inspector.locator('[data-acp-inspector-tab="changes"]').click();
  await inspector.locator('[data-acp-inspector-file="src/created.ts"]').click();
  const drawer = inspector.locator('[data-acp-diff-drawer]');
  await expect(drawer).toBeVisible();

  const net = drawer.locator('[data-acp-diff-net]');
  await expect(net).toBeVisible();
  const groups = net.locator('[data-diff-hunk-group]');
  await expect(groups).toHaveCount(1);

  await hoverHunk(groups.first());
  await groups.first().locator('[data-diff-hunk-reject]').click();
  await expect.poll(() => reviewText(page, 'src/created.ts')).toBeNull();

  // Drawer shows deleted/reverted state instead of falling back to the tool's creation diff.
  await expect(drawer.locator('[data-acp-diff-net-reverted]')).toBeVisible();
  await expect(drawer.locator('[data-acp-diff-net-reverted]')).toContainText('已回退并从磁盘删除');
  await expect(drawer.locator('[data-acp-diff-reverted-badge]')).toHaveText('已回退');
  await expect(drawer.locator('[data-acp-diff-net]')).toHaveCount(0);
  await expect(drawer.locator('[data-content="diff"]')).toHaveCount(0);
  await expect(drawer.locator('[data-acp-diff-drawer-stats]')).toHaveCount(0);

  // Undoing the revert restores the file and brings back its net creation diff.
  const toast = page.locator('.toast').filter({ has: page.locator('[data-toast-action]') });
  await expect(toast).toContainText('已回退');
  await toast.locator('[data-toast-action]').click();
  await expect.poll(() => reviewText(page, 'src/created.ts')).toBe(CREATED);
  await expect(drawer.locator('[data-acp-diff-net-reverted]')).toHaveCount(0);
  await expect(net).toBeVisible();
  await expect(net.locator('[data-diff-hunk-group]')).toHaveCount(1);
  await expect(drawer.locator('[data-acp-diff-drawer-stats]')).toContainText('+2');
});
