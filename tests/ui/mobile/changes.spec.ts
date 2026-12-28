import type { Page } from '@playwright/test';
import { assertNoHorizontalOverflow, baseUrl, expect, installBridge, test } from './fixtures';
import type { HarnessOptions } from './harness';

const PATHS = [
  'README.md', 'docs/authorization.md', 'src/api/session.rs', 'src/authz.rs', 'src/legacy/token.rs',
  'src/policy/evaluator.rs', 'src/config.rs', 'src/main.rs', 'src/server/mod.rs', 'tests/authz_test.rs',
];
const STATUS: Record<string, string> = {
  'docs/authorization.md': 'untracked', 'src/legacy/token.rs': 'delete', 'src/config.rs': 'rename',
};

const list = (diff: Record<string, unknown> = {}) => ({
  acp_get_worktree_diff: {
    kind: 'acp_worktree_diff',
    payload: {
      diff: {
        available: true, reason: null, branch: 'main', truncated: false,
        files: PATHS.map((path) => ({
          path, oldPath: null, status: STATUS[path] ?? 'modify', staged: false, unstaged: true, additions: 4, deletions: 1,
        })),
        ...diff,
      },
    },
  },
});

/** Two changes. The first adds 40 lines, so that both never fit on a phone. */
const before = Array.from({ length: 80 }, (_, index) => `line ${index + 1}`);
const after = before.flatMap((line, index) => {
  if (index === 4) return [`${line} changed`, ...Array.from({ length: 40 }, (_, extra) => `extra ${extra + 1}`)];
  return index === 69 ? `${line} changed` : line;
});
const fileDiff = (diff: Record<string, unknown> = {}, review: Record<string, unknown> | null = {}) => ({
  acp_get_worktree_file_diff: {
    kind: 'acp_worktree_file_diff',
    payload: {
      diff: {
        path: 'src/authz.rs', oldPath: null, change: 'modify', oldText: before.join('\n'), newText: after.join('\n'),
        isBinary: false, truncated: false, ...diff,
      },
      review_diff: review && {
        available: true, reason: null, path: 'src/authz.rs', baseText: before.join('\n'), currentText: after.join('\n'),
        baseRef: 'base-1', currentHash: 'hash-1', ...review,
      },
    },
  },
});

async function openChanges(page: Page, options: HarnessOptions = {}) {
  await installBridge(page, { pendingMode: 'none', allowPersistentRules: true, ...options });
  await page.goto(baseUrl);
  await page.getByTestId('conversation-row-acp-main').click();
  // The button in the header is there only with changes; the menu has the entry always.
  await page.getByTestId('chat-menu-btn').click();
  await page.getByTestId('menu-action-changes').click();
  await expect(page.getByTestId('changes-files-view')).toBeVisible();
}

const calls = (page: Page, method: string): Promise<any[]> => page.evaluate(
  (name) => (window as any).__MOBILE_TEST__.getRpcLog().filter((call: any) => call.method === name).map((call: any) => call.params),
  method,
);

async function setGit(page: Page, patch: Record<string, unknown>) {
  await page.evaluate((next) => {
    (window as any).__MOBILE_TEST__.gitState = {
      available: true, branch: 'feat/authz', detachedHead: false, headOid: 'abc1234', upstream: 'origin/feat/authz',
      remoteName: 'origin', ahead: 0, behind: 0, inProgressOp: null, isLinkedWorktree: false, defaultBaseBranch: 'main',
      indexRevision: 'index-1', worktreeRevision: 'worktree-1', stagedFiles: [], unstagedFiles: [], untrackedFiles: [],
      conflictedFiles: [], recentCommits: [], prCli: 'gh', webPrUrl: null, ...next,
    };
  }, patch);
}

const row = (page: Page, text: string) => page.locator('[data-row]', { hasText: text }).last();

test('R4: changes review scopes, line comments added to draft without auto-send, rewind + undo, and Git delivery high-risk gating', async ({
  page,
}) => {
  // First verify Git write gate blocks when allowPersistentRules is false: one explanation and no form at all
  await openChanges(page, { allowPersistentRules: false });
  await page.getByTestId('changes-tab-git').click();
  await expect(page.getByTestId('changes-git-permission-banner')).toBeVisible();
  const gitView = page.getByTestId('changes-git-view');
  await expect(gitView.locator('input, textarea, [role="switch"], [role="checkbox"]')).toHaveCount(0);
  await expect(page.getByTestId('changes-git-commit-btn')).toHaveCount(0);
  await page.getByTestId('changes-git-more').click();
  await expect(page.getByTestId('changes-git-more-refresh')).toBeVisible();
  for (const id of ['commit', 'push', 'pr', 'merge', 'stage-all']) {
    await expect(page.getByTestId(`changes-git-more-${id}`)).toHaveCount(0);
  }

  // Now enable control + high-risk write authorization
  await installBridge(page, { pendingMode: 'none', allowPersistentRules: true });
  await page.goto(baseUrl);
  await page.getByTestId('conversation-row-acp-main').click();
  await page.getByTestId('chat-composer-input').fill('Draft prefix');
  await page.getByTestId('chat-changes-btn').click();

  // Switch review scope to turn, open file diff, add line comment
  await page.getByTestId('changes-scope').click();
  await page.getByTestId('changes-scope-turn').click();
  await page.getByTestId('changes-file-src/authz.rs').click();
  await expect(page.getByTestId('changes-diff-view')).toBeVisible();
  await row(page, 'verify_signature').click();
  await page.getByTestId('changes-comment-input').fill('Please double-check signature expiry');
  await page.getByTestId('changes-comment-save-btn').click();
  expect((await calls(page, 'acp_get_worktree_file_diff')).at(-1).review_scope).toBe('turn');

  // Add comment to draft -> returns to chat with comment appended and ZERO acp_send_prompt calls
  await page.getByTestId('changes-diff-add-draft-btn').click();
  await expect(page.getByTestId('chat-composer-input')).toHaveValue(
    /Draft prefix[\s\S]*Please double-check signature expiry/,
  );
  expect(await calls(page, 'acp_send_prompt')).toEqual([]);

  // Checkpoint rewind preview -> confirm -> undo, which is confirmed as well
  await page.getByTestId('chat-changes-btn').click();
  await page.getByTestId('changes-more').click();
  await page.getByTestId('changes-more-checkpoints').click();
  await page.getByTestId('changes-checkpoint-preview-turn-1').click();
  await expect(page.getByTestId('changes-rewind-preview-files')).toContainText('src/authz.rs');
  expect(await calls(page, 'acp_rewind_checkpoint')).toEqual([]);
  await page.getByTestId('changes-rewind-confirm-btn').click();
  await expect(page.getByTestId('changes-undo-banner')).toBeVisible();
  await page.getByTestId('changes-undo-rewind-btn').click();
  expect(await calls(page, 'acp_undo_rewind')).toEqual([]);
  await page.getByTestId('changes-rewind-confirm-btn').click();
  await expect.poll(async () => (await calls(page, 'acp_undo_rewind')).length).toBe(1);
  await expect(page.getByTestId('changes-undo-banner')).toHaveCount(0);

  // Git delivery: choose files -> Commit -> Push -> Create PR, each offered when its turn comes
  await page.getByTestId('changes-tab-git').click();
  await page.getByTestId('changes-git-commit-title').fill('feat: harden authz');
  await expect(page.getByTestId('changes-git-commit-btn')).toBeDisabled();
  await page.getByTestId('changes-git-file-src/authz.rs').click();
  await expect(page.getByTestId('changes-git-file-src/authz.rs')).toBeChecked();
  await page.getByTestId('changes-git-commit-btn').click();
  await page.getByTestId('changes-git-push-btn').click();
  await page.getByTestId('changes-git-pr-title').fill('Harden authz middleware');
  await page.getByTestId('changes-git-pr-btn').click();
  await expect(page.getByTestId('changes-git-pr-result')).toContainText('Created PR #42');
  await expect(page.getByTestId('changes-git-pr-link')).toHaveAttribute('href', /pull\/42/);
  await expect(page.getByTestId('changes-git-pr-btn')).toHaveCount(0);
});

test('R7: rows name file, folder and line counts, and ten files are read without going back to the list', async ({ page }) => {
  await openChanges(page, { rpcResults: { ...list(), ...fileDiff() } });
  const added = page.getByTestId('changes-file-docs/authorization.md');
  await expect(added).toHaveText('authorization.md新增 · docs+4−1');
  await expect(page.getByTestId('changes-file-src/legacy/token.rs')).toContainText('删除 · src/legacy');
  await expect(page.getByTestId('changes-file-src/config.rs')).toContainText('重命名 · src');
  await expect(page.getByTestId('changes-file-src/main.rs')).toHaveText('main.rssrc+4−1');

  await page.getByTestId(`changes-file-${PATHS[0]}`).click();
  const next = page.getByTestId('changes-next-hunk-btn');
  const hunk = page.getByTestId('changes-hunk-counter');
  for (let file = 1; file <= PATHS.length; file += 1) {
    await expect(page.getByTestId('changes-file-counter')).toHaveText(`文件 ${file} / 10`);
    await expect(hunk).toHaveText('第 1 / 2 处');
    await next.click();
    await expect(hunk).toHaveText('第 2 / 2 处');
    await expect(row(page, 'line 70 changed')).toBeInViewport();
    if (file < PATHS.length) {
      await expect(next).toHaveText('下一个文件');
      await next.click();
    }
  }
  await expect(next).toBeDisabled();
  const reviewed = (await calls(page, 'acp_get_worktree_file_diff')).map((params) => params.path);
  expect(reviewed).toEqual(PATHS);

  // Backwards a file opens at its last change; scrolling by hand moves the counter.
  await page.getByTestId('changes-prev-hunk-btn').click();
  await page.getByTestId('changes-prev-hunk-btn').click();
  await expect(page.getByTestId('changes-file-counter')).toHaveText('文件 9 / 10');
  await expect(hunk).toHaveText('第 2 / 2 处');
  await expect(row(page, 'line 70 changed')).toBeInViewport();
  await row(page, 'line 5 changed').evaluate((element) => element.scrollIntoView({ block: 'center' }));
  await expect(hunk).toHaveText('第 1 / 2 处');

  await page.getByTestId('changes-diff-back-btn').click();
  await expect(page.getByTestId('changes-files-view')).toBeVisible();
});

const explained: Array<[string, HarnessOptions, string, string]> = [
  ['a binary file', { rpcResults: { ...list(), ...fileDiff({ isBinary: true }, null) } }, 'changes-binary', '二进制文件'],
  ['a truncated file without comparable text', { rpcResults: { ...list(), ...fileDiff({ truncated: true }, { available: false, reason: 'too_large', baseText: null, currentText: null }) } }, 'changes-too-large', '文件过大'],
  ['a truncated file with a comparison', { rpcResults: { ...list(), ...fileDiff({ truncated: true }) } }, 'changes-truncated', '已截断'],
  ['a file without text changes', { rpcResults: { ...list(), ...fileDiff({}, { currentText: before.join('\n') }) } }, 'changes-no-text-change', '没有文字改动'],
  ['a file that cannot be read', { rpcResults: list(), rpcErrors: { acp_get_worktree_file_diff: { code: 'internal_error', message: 'read failed' } } }, 'changes-file-error', 'read failed'],
];
for (const [name, options, testId, text] of explained) {
  test(`R7: ${name} is explained and does not stop the reader`, async ({ page }) => {
    await openChanges(page, options);
    await page.getByTestId('changes-file-src/authz.rs').click();
    await expect(page.getByTestId(testId)).toContainText(text);
    if (testId === 'changes-truncated') return;
    await page.getByTestId('changes-next-hunk-btn').click();
    await expect(page.getByTestId('changes-file-counter')).toHaveText('文件 5 / 10');
  });
}

test('R7: an empty, failed, unavailable or shortened list says so, and a failed one can be retried', async ({ page }) => {
  await openChanges(page, { emptyWorktreeDiff: true });
  await expect(page.getByTestId('changes-empty')).toContainText('没有未提交的改动');

  await openChanges(page, { worktreeDiffError: true });
  await expect(page.getByTestId('changes-error')).toContainText('git diff failed');
  const reads = (await calls(page, 'acp_get_worktree_diff')).length;
  await page.getByTestId('changes-retry-btn').click();
  await expect.poll(async () => (await calls(page, 'acp_get_worktree_diff')).length).toBeGreaterThan(reads);

  await openChanges(page, { rpcResults: list({ available: false, reason: 'not_git_repo', files: [] }) });
  await expect(page.getByTestId('changes-unavailable')).toContainText('不是 Git 仓库');

  await openChanges(page, { rpcResults: list({ truncated: true }) });
  await expect(page.getByTestId('changes-file-list')).toContainText('只显示前 10 个');
});

test('R7: pulling the list down reads it again', async ({ page }) => {
  await openChanges(page);
  await expect(page.getByTestId('changes-file-list')).toBeVisible();
  const reads = (await calls(page, 'acp_get_worktree_diff')).length;
  const pull = (distance: number, release: boolean) => page.getByTestId('changes-file-list').evaluate((element, [dy, end]) => {
    const send = (type: string, y: number) => {
      const touch = new Touch({ identifier: 1, target: element, clientX: 200, clientY: y });
      element.dispatchEvent(new TouchEvent(type, {
        bubbles: true, cancelable: true, touches: type === 'touchend' ? [] : [touch], changedTouches: [touch],
      }));
    };
    send('touchstart', 200);
    send('touchmove', 200 + Number(dy) / 2);
    send('touchmove', 200 + Number(dy));
    if (end) send('touchend', 200 + Number(dy));
  }, [distance, release] as const);

  await pull(60, true);
  await expect(page.getByTestId('changes-pull')).toHaveCount(0);
  expect((await calls(page, 'acp_get_worktree_diff')).length).toBe(reads);
  await pull(140, false);
  await expect(page.getByTestId('changes-pull')).toContainText('松开刷新');
  await pull(140, true);
  await expect.poll(async () => (await calls(page, 'acp_get_worktree_diff')).length).toBe(reads + 1);
  await expect(page.getByTestId('changes-pull')).toHaveCount(0);
});

test('R7: a line opens its note and the revert of its change; a refresh keeps the text', async ({ page }) => {
  await openChanges(page, { rpcResults: { ...list(), ...fileDiff() } });
  await page.getByTestId('changes-file-src/authz.rs').click();
  await expect(page.getByTestId('changes-comment-editor')).toHaveCount(0);

  // A line outside a change takes a note only.
  await page.locator('[data-row]').first().click();
  await expect(page.getByTestId('changes-comment-input')).toBeVisible();
  await expect(page.locator('[data-testid^="changes-revert-hunk-"]')).toHaveCount(0);

  // An unfinished note moves with the next tap and survives new content.
  await page.getByTestId('changes-comment-input').fill('Keep this text');
  await row(page, 'line 5 changed').click();
  await expect(page.getByTestId('changes-comment-input')).toHaveValue('Keep this text');
  const reads = (await calls(page, 'acp_get_worktree_file_diff')).length;
  await page.getByTestId('changes-more').click();
  await page.getByTestId('changes-more-refresh').click();
  await expect.poll(async () => (await calls(page, 'acp_get_worktree_file_diff')).length).toBe(reads + 1);
  await expect(page.getByTestId('changes-comment-input')).toHaveValue('Keep this text');

  await page.getByTestId('changes-revert-hunk-0').click();
  await expect(page.getByTestId('changes-rewind-confirm-sheet')).toContainText('src/authz.rs');
  expect(await calls(page, 'acp_rewind_checkpoint')).toEqual([]);
  await page.getByTestId('changes-rewind-confirm-btn').click();
  await expect(page.getByTestId('changes-undo-banner')).toBeAttached();
  const [request] = await calls(page, 'acp_rewind_checkpoint');
  expect(request.target).toMatchObject({
    kind: 'hunk', scope: 'all', path: 'src/authz.rs', base_ref: 'base-1', expected_hash: 'hash-1',
    hunk: { old_start: 5, old_count: 1, new_start: 5, new_count: 41 },
  });
});

test('R7: a change that differs from the one shown cannot be reverted', async ({ page }) => {
  await openChanges(page, {
    rpcResults: {
      ...list(), ...fileDiff(),
      acp_preview_rewind: {
        kind: 'acp_rewind_preview',
        payload: { preview: { available: true, reason: null, path: 'src/authz.rs', baseText: null, currentText: null, baseRef: 'base-1', currentHash: 'hash-2' } },
      },
    },
  });
  await page.getByTestId('changes-file-src/authz.rs').click();
  await row(page, 'line 5 changed').click();
  await page.getByTestId('changes-revert-hunk-0').click();
  await expect(page.getByTestId('changes-rewind-confirm-sheet')).toContainText('请刷新后再回退');
  await expect(page.getByTestId('changes-rewind-confirm-btn')).toBeDisabled();
});

test('R7: notes replace their earlier section in the draft, and an outdated note stays out', async ({ page }) => {
  await openChanges(page, { rpcResults: { ...list(), ...fileDiff() } });
  const addNote = async (line: string, text: string) => {
    await page.getByTestId('changes-file-src/authz.rs').click();
    await row(page, line).click();
    await page.getByTestId('changes-comment-input').fill(text);
    await page.getByTestId('changes-comment-save-btn').click();
    await page.getByTestId('changes-diff-add-draft-btn').click();
  };
  await addNote('line 5 changed', 'First note');
  await page.getByTestId('chat-changes-btn').click();
  await addNote('line 70 changed', 'Second note');
  const draft = await page.getByTestId('chat-composer-input').inputValue();
  expect(draft.match(/## Diff Review/g)).toHaveLength(1);
  expect(draft.match(/First note/g)).toHaveLength(1);
  expect(draft).toContain('Second note');
  expect(await calls(page, 'acp_send_prompt')).toEqual([]);

  // The first line changes on the desktop: its note is shown as outdated and not counted for the draft.
  const moved = after.map((line, index) => (index === 4 ? 'something else' : line)).join('\n');
  await openChanges(page, { rpcResults: { ...list(), ...fileDiff({ newText: moved }, { currentText: moved }) } });
  await page.getByTestId('changes-file-src/authz.rs').click();
  await expect(page.getByTestId('changes-stale-comments-banner')).toContainText('First note');
  await expect(page.getByTestId('changes-stale-count-pill')).toContainText('1 条');
  await expect(page.getByTestId('changes-diff-add-draft-btn')).toHaveText('把 1 条批注加入草稿');
  await page.getByTestId('changes-diff-back-btn').click();
  await expect(page.getByTestId('changes-file-src/authz.rs')).toContainText('批注已过期');
});

test('R7: Git commits everything against the reviewed state, and every step stays reachable', async ({ page }) => {
  await openChanges(page);
  await setGit(page, { ahead: 1, unstagedFiles: [{ path: 'src/a.rs', code: 'M' }], stagedFiles: [{ path: 'b.txt', code: 'A' }], worktreeRevision: 'worktree-2' });
  await page.getByTestId('changes-tab-git').click();
  await page.getByTestId('changes-git-commit-title').fill('feat: all');
  await expect(page.getByTestId('changes-git-file-src/a.rs')).not.toBeChecked();
  await page.getByTestId('changes-git-commit-stage-all').click();
  await expect(page.getByTestId('changes-git-file-src/a.rs')).toBeChecked();

  // Another step from the menu keeps the text; back returns to the suggested step.
  await page.getByTestId('changes-git-more').click();
  await page.getByTestId('changes-git-more-pr').click();
  await expect(page.getByTestId('changes-git-pr-title')).toBeVisible();
  await expect(page.getByTestId('changes-git-commit-btn')).toHaveCount(0);
  await page.getByTestId('changes-git-back-btn').click();
  await expect(page.getByTestId('changes-git-commit-title')).toHaveValue('feat: all');
  await page.getByTestId('changes-git-commit-btn').click();
  await expect(page.getByTestId('changes-git-push-btn')).toBeVisible();
  const [commit] = await calls(page, 'git_commit');
  expect(commit).toMatchObject({ title: 'feat: all', stage_all: true, expected_revision: 'worktree-2' });
});

test('R7: a merge conflict is aborted first and kept only on request', async ({ page }) => {
  const status = {
    available: true, branch: 'feat/authz', detachedHead: false, upstream: 'origin/feat/authz', remoteName: 'origin',
    ahead: 0, behind: 0, inProgressOp: null, isLinkedWorktree: true, defaultBaseBranch: 'main', stagedFiles: [],
    unstagedFiles: [], untrackedFiles: [], conflictedFiles: [], recentCommits: [],
  };
  await openChanges(page, {
    rpcResults: {
      git_merge_worktree: {
        kind: 'git_merge_worktree_result',
        payload: {
          result: {
            outcome: 'conflictAborted', mode: 'squash', sourceBranch: 'feat/authz', targetBranch: 'main',
            conflictedFiles: ['src/authz.rs'], aborted: true, message: 'conflict', status,
          },
        },
      },
    },
  });
  await setGit(page, { isLinkedWorktree: true });
  await page.getByTestId('changes-tab-git').click();
  await page.getByTestId('changes-git-more').click();
  await page.getByTestId('changes-git-more-merge').click();
  await page.getByTestId('changes-git-merge-mode').click();
  await page.getByTestId('changes-git-merge-mode-squash').click();
  await page.getByTestId('changes-git-merge-btn').click();
  await expect(page.getByTestId('changes-git-merge-conflict')).toContainText('src/authz.rs');
  await page.getByTestId('changes-git-keep-conflicts').click();
  await expect.poll(async () => (await calls(page, 'git_merge_worktree')).map((params) => params.keep_conflicts)).toEqual([false, true]);
  expect((await calls(page, 'git_merge_worktree'))[0]).toMatchObject({ mode: 'squash', target_branch: 'main' });
});

test('R7: a read-only device sees changes and Git but no write', async ({ page }) => {
  await openChanges(page, { permission: 'readonly', rpcResults: { ...list(), ...fileDiff() } });
  await page.getByTestId('changes-file-src/authz.rs').click();
  await row(page, 'line 5 changed').click();
  await expect(page.getByTestId('changes-comment-input')).toBeVisible();
  await expect(page.locator('[data-testid^="changes-revert-hunk-"]')).toHaveCount(0);
  await page.getByTestId('changes-diff-back-btn').click();
  await page.getByTestId('changes-more').click();
  await page.getByTestId('changes-more-checkpoints').click();
  const checkpoint = page.getByTestId('changes-checkpoint-preview-turn-1');
  await expect(checkpoint).toBeVisible();
  expect(await checkpoint.evaluate((element) => element.tagName)).toBe('DIV');
  await page.keyboard.press('Escape');
  await page.getByTestId('changes-tab-git').click();
  await expect(page.getByTestId('changes-git-permission-banner')).toContainText('只读');
  await expect(page.getByTestId('changes-git-view').locator('input, textarea, [role="checkbox"]')).toHaveCount(0);
});

test('R7: beside the chat at 1280px the pane keeps its steps in view and lines work from the keyboard', async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 800 });
  await openChanges(page, { rpcResults: { ...list(), ...fileDiff() } });
  const pane = page.getByTestId('chat-changes-pane');
  await pane.getByTestId('changes-file-src/authz.rs').click();
  await expect(pane.getByTestId('changes-next-hunk-btn')).toBeInViewport();
  await pane.locator('[data-row]').first().focus();
  await page.keyboard.press('ArrowDown');
  await page.keyboard.press('Enter');
  await expect(pane.getByTestId('changes-comment-input')).toBeVisible();
  await assertNoHorizontalOverflow(page, 'changes-pane-1280');
  await pane.getByTestId('changes-diff-back-btn').click();
  await expect(pane.getByTestId('changes-files-view')).toBeVisible();
  await pane.getByTestId('changes-tab-git').click();
  await expect(pane.getByTestId('changes-git-commit-btn')).toBeInViewport();
});
