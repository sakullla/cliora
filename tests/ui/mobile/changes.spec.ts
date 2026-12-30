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

async function openChanges(page: Page, options: HarnessOptions = {}, prepare?: () => Promise<void>) {
  await installBridge(page, { pendingMode: 'none', allowPersistentRules: true, ...options });
  await prepare?.();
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
  await expect(page.getByTestId('changes-git-pr-result')).toContainText('已为 feat/authz 创建 PR');
  await expect(page.getByTestId('changes-git-pr-link')).toHaveAttribute('href', /pull\/42/);
  await expect(page.getByTestId('changes-git-pr-btn')).toHaveCount(0);
});

test('the change filter follows a rename, keeps its scope and steps only through matching files', async ({ page }) => {
  const files = list().acp_get_worktree_diff.payload.diff.files.map(entry => ({
    ...entry, oldPath: entry.status === 'rename' ? 'src/legacy/env.rs' : null,
  }));
  await openChanges(page, { rpcResults: { ...list({ files }), ...fileDiff() } });
  const query = page.getByTestId('changes-filter');
  const summary = page.getByTestId('changes-summary');
  await expect(summary).toHaveText('10 个文件+40−10');
  await query.fill('SRC\\legacy\\env config');
  const renamed = page.getByTestId('changes-file-src/config.rs');
  await expect(renamed).toContainText('src/legacy/env.rs');
  await expect(renamed.locator('mark').filter({ hasText: 'env' })).toHaveCount(1);
  await query.press('Enter');
  await expect(page.getByTestId('changes-file-path')).toContainText('src/legacy/env.rs');
  await page.getByTestId('changes-diff-back-btn').click();
  await query.fill('AUTHZ rs');
  await expect(summary).toHaveText('2 / 10 个文件+8−2');
  await page.getByTestId('changes-scope').click();
  await page.getByTestId('changes-scope-worktree').click();
  await expect(query).toHaveValue('');
  await page.getByTestId('changes-scope').click();
  await page.getByTestId('changes-scope-all').click();
  await expect(query).toHaveValue('AUTHZ rs');
  await page.getByTestId('changes-file-src/authz.rs').click();
  await expect(page.getByTestId('changes-file-counter')).toHaveText('文件 1 / 2');
  await page.getByTestId('changes-next-hunk-btn').click();
  await page.getByTestId('changes-next-hunk-btn').click();
  await expect(page.getByTestId('changes-file-counter')).toHaveText('文件 2 / 2');
  expect((await calls(page, 'acp_get_worktree_file_diff')).at(-1).path).toEqual('tests/authz_test.rs');
  await assertNoHorizontalOverflow(page, 'filtered changes');
});

test('filtering changes does not turn a hidden note into an orphan or lose an unsaved line', async ({ page }) => {
  await page.setViewportSize({ width: 320, height: 480 });
  await openChanges(page, { rpcResults: { ...list(), ...fileDiff() } });
  await page.getByTestId('changes-file-src/authz.rs').click();
  await row(page, 'line 5 changed').click();
  await page.getByTestId('changes-comment-input').fill('Keep this edit');
  await page.getByTestId('changes-diff-back-btn').click();
  await page.getByTestId('changes-filter').fill('README');
  await page.getByTestId('changes-noted').click();
  await expect(page.getByTestId('changes-filter-empty')).toBeVisible();
  await expect(page.getByTestId('changes-unsaved-notes')).toHaveCount(0);
  await page.getByTestId('changes-filter-clear').click();
  await expect(page.getByTestId('changes-file-list').getByRole('button')).toHaveCount(1);
  await page.getByTestId('changes-file-src/authz.rs').click();
  await expect(page.getByTestId('changes-comment-input')).toHaveValue('Keep this edit');
  await assertNoHorizontalOverflow(page, 'unsaved change');
});

test('find in changes counts visible lines, follows the keyboard, and keeps an open note', async ({ page }) => {
  await page.setViewportSize({ width: 360, height: 320 });
  await openChanges(page, { rpcResults: { ...list(), ...fileDiff() } });
  await page.getByTestId('changes-file-src/authz.rs').click();
  await row(page, 'line 5 changed').click();
  await page.getByTestId('changes-comment-input').fill('A local review');
  await page.getByTestId('changes-find').click();
  const input = page.getByTestId('diff-search-input');
  const current = page.locator('[data-current-match] mark');
  await expect(input).toBeFocused();
  await input.fill('line 27');
  await expect(page.getByTestId('diff-search-count')).toHaveText('没有匹配');
  await input.fill('CHANGED');
  await expect(page.getByTestId('diff-search-count')).toContainText('1 / 2');
  await input.press('Enter');
  await expect(page.getByTestId('diff-search-count')).toContainText('2 / 2');
  await expect(current).toBeInViewport({ ratio: 1 });
  await expect(row(page, 'line 70 changed')).toHaveAttribute('data-current-match', 'true');
  await input.press('Shift+F3');
  await expect(row(page, 'line 5 changed')).toHaveAttribute('data-current-match', 'true');
  await input.press('Escape');
  await expect(input).toHaveValue('');
  await input.press('Escape');
  await expect(input).toHaveCount(0);
  await expect(page.getByTestId('changes-comment-input')).toHaveValue('A local review');
  await expect(page.getByTestId('changes-comment-save-btn')).toBeInViewport({ ratio: 1 });
});

test('a long unwrapped line reveals its first match on the right without double-counting it', async ({ page }) => {
  const newText = 'x'.repeat(130) + ' NeedLE needle';
  await page.setViewportSize({ width: 320, height: 520 });
  await openChanges(page, { rpcResults: { ...list(), ...fileDiff({ oldText: '', newText }, { baseText: '', currentText: newText }) } });
  await page.getByTestId('changes-file-src/authz.rs').click();
  await page.getByTestId('changes-more').click();
  await page.getByTestId('changes-more-wrap').click();
  await page.getByTestId('changes-find').press('Control+f');
  await page.getByTestId('diff-search-input').fill('needle');
  await expect(page.getByTestId('diff-search-count')).toContainText('1 / 1');
  const hits = page.locator('[data-current-match] mark');
  await expect(hits).toHaveCount(2);
  await expect(hits.first()).toBeInViewport({ ratio: 1 });
  await page.getByTestId('diff-search-close').click();
  await expect(page.getByTestId('changes-lines')).toContainText(newText);
  await assertNoHorizontalOverflow(page, 'no wrap after search');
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
  await expect(page.getByTestId('changes-rewind-confirm-sheet')).toHaveCount(0);
  await expect(page.getByTestId('changes-comment-input')).toHaveValue('Keep this text');
  // The offer to undo leaves the room to the note.
  await expect(page.getByTestId('changes-undo-banner')).toHaveCount(0);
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

/**
 * A desktop whose files change: a revert, an undo and an edit of the AI show in every later answer, and an
 * outdated request is refused as checkpoint.rs does it. `hold` delays a call, `late` delays its answer.
 */
function changingDesktop({ files, base }: { files: Record<string, string>; base: string }) {
  const win = window as any;
  const hash = (path: string) => `hash-${desk.version[path]}`;
  const desk = win.__DESK__ = {
    files, base, busy: false, undo: null as null | { id: string; path: string; text: string; version: number },
    version: Object.fromEntries(Object.keys(files).map((path) => [path, 1])) as Record<string, number>,
    hold: {} as Record<string, Promise<void>>, late: {} as Record<string, Promise<void>>, answers: {} as Record<string, any>,
    edit(path: string, text: string) {
      desk.files[path] = text;
      desk.version[path] += 1;
    },
  };
  const answer = (method: string, params: any): any => {
    if (desk.answers[method]) return desk.answers[method];
    if (method === 'acp_get_worktree_diff') {
      return { kind: 'acp_worktree_diff', payload: { diff: {
        available: true, reason: null, branch: 'main', truncated: false,
        files: Object.keys(desk.files).filter((path) => desk.files[path] !== base)
          .map((path) => ({ path, oldPath: null, status: 'modify', staged: false, unstaged: true, additions: 1, deletions: 1 })),
      } } };
    }
    const path = params.path ?? params.target?.path;
    const review = { available: true, reason: null, path, baseText: base, currentText: desk.files[path], baseRef: 'base-1', currentHash: hash(path) };
    if (method === 'acp_get_worktree_file_diff') {
      return { kind: 'acp_worktree_file_diff', payload: {
        diff: { path, oldPath: null, change: 'modify', oldText: base, newText: desk.files[path], isBinary: false, truncated: false },
        review_diff: review,
      } };
    }
    if (method === 'acp_preview_rewind') return { kind: 'acp_rewind_preview', payload: { preview: review } };
    if (method === 'acp_rewind_checkpoint') {
      const result = (payload: object) => ({ kind: 'acp_hunk_revert_result', payload: { reason: null, path, undo_id: null, ...payload } });
      if (desk.busy) return result({ status: 'turn_busy' });
      if (params.target.expected_hash !== hash(path)) return result({ status: 'conflict', reason: 'file_changed' });
      const { old_start, old_count, new_start, new_count } = params.target.hunk;
      const lines = desk.files[path].split('\n');
      const text = desk.files[path];
      lines.splice(new_start - 1, new_count, ...base.split('\n').slice(old_start - 1, old_start - 1 + old_count));
      desk.edit(path, lines.join('\n'));
      desk.undo = { id: `undo-${desk.version[path]}`, path, text, version: desk.version[path] };
      return result({ status: 'reverted', undo_id: desk.undo.id });
    }
    if (method === 'acp_undo_rewind') {
      const result = (status: string, paths: string[] = []) => ({ kind: 'acp_undo_result', payload: { status, reason: null, paths } });
      if (desk.busy) return result('turn_busy');
      if (desk.undo?.id !== params.undo_id) return result('expired');
      if (desk.version[desk.undo!.path] !== desk.undo!.version) return result('changed_since_revert', [desk.undo!.path]);
      desk.edit(desk.undo!.path, desk.undo!.text);
      return result('restored', [desk.undo!.path]);
    }
    return null;
  };
  const bridge = win.__CLIORA_MOBILE_BRIDGE__;
  const invoke = bridge.invoke;
  bridge.invoke = async (cmd: string, args: any) => {
    const { method, params = {} } = (cmd === 'mobile_send_rpc' && args?.request) || {};
    await desk.hold[method];
    const plain = await invoke(cmd, args);
    const result = method ? structuredClone(answer(method, params) ?? plain) : plain;
    await desk.late[method];
    return result;
  };
}

const FILES = ['src/authz.rs', 'src/config.rs', 'src/main.rs'];
const oneChange = before.map((line, index) => (index === 4 ? `${line} changed` : line));

/** `texts` are the current contents of the first files; the others have both changes. */
async function openDesktop(page: Page, texts: string[][] = [], file: string | null = FILES[0]) {
  const files = Object.fromEntries(FILES.map((path, index) => [path, (texts[index] ?? after).join('\n')]));
  await openChanges(page, {}, () => page.addInitScript(changingDesktop, { files, base: before.join('\n') }));
  if (file) await page.getByTestId(`changes-file-${file}`).click();
}

const onDesk = (page: Page, change: (desk: any, value: any) => void, value?: unknown) =>
  page.evaluate(([source, arg]) => {
    // eslint-disable-next-line no-new-func
    new Function('desk', 'value', `(${source})(desk, value)`)((window as any).__DESK__, arg);
  }, [change.toString(), value] as const);

let sequence = 100;
/** What the desktop sends after the AI or Git changed files. */
const announce = (page: Page) => page.evaluate((seq) => (window as any).__MOBILE_TEST__.emitEvent({
  kind: 'remote_event',
  payload: { host_id: 'host-studio', seq, event: { event: 'acp_worktree_changed', data: { session_id: 'acp-main', reason: 'edit' } } },
}), sequence += 1);

const aiEdits = async (page: Page, text: string[], path = FILES[0]) => {
  await onDesk(page, (desk, [file, next]) => desk.edit(file, next), [path, text.join('\n')]);
};
const confirmRevert = async (page: Page, line: string) => {
  await row(page, line).click();
  await page.locator('[data-testid^="changes-revert-hunk-"]').click();
  await expect(page.getByTestId('changes-rewind-confirm-btn')).toBeEnabled();
  await page.getByTestId('changes-rewind-confirm-btn').click();
};
const addNote = async (page: Page, line: string, text: string) => {
  await row(page, line).click();
  await page.getByTestId('changes-comment-input').fill(text);
  await page.getByTestId('changes-comment-save-btn').click();
  await expect(page.getByTestId('changes-comment-input')).toHaveCount(0);
};
const editButtons = (page: Page) => page.locator('button[data-testid^="changes-comment-edit-diff-comment-"]');
const visible = (page: Page, testId: string) => expect(page.getByTestId(testId)).toBeInViewport({ ratio: 1 });

for (const [width, height] of [[390, 844], [360, 640]]) {
  test(`R7: after a revert the result, its undo and the steps are in view at ${width}px`, async ({ page }) => {
    await page.setViewportSize({ width, height });
    await openDesktop(page);
    await page.getByTestId('changes-next-hunk-btn').click();
    await confirmRevert(page, 'line 70 changed');
    await visible(page, 'changes-undo-banner');
    await visible(page, 'changes-hunk-nav');
    await expect(page.getByTestId('changes-undo-banner')).toContainText('已回退 src/authz.rs 中的一处改动');
    await expect(page.getByTestId('changes-comment-editor')).toHaveCount(0);
    await expect(page.locator('[data-row]', { hasText: 'line 70 changed' })).toHaveCount(0);
    await expect(page.getByTestId('changes-hunk-counter')).toHaveText('第 1 / 1 处');

    // The undo stays with its file while reading on, and works from there.
    await page.getByTestId('changes-next-hunk-btn').click();
    await expect(page.getByTestId('changes-file-counter')).toHaveText('文件 2 / 3');
    await expect(page.getByTestId('changes-undo-banner')).toHaveCount(0);
    await page.getByTestId('changes-prev-hunk-btn').click();
    await page.getByTestId('changes-undo-rewind-btn').click();
    await page.getByTestId('changes-rewind-confirm-btn').click();
    await expect(page.getByTestId('changes-undo-banner')).toHaveCount(0);
    await expect(row(page, 'line 70 changed')).toBeAttached();
    await expect(page.getByTestId('changes-hunk-counter')).toContainText('/ 2 处');
  });
}

test('R7: a revert keeps a text that was being written, and keeps it in view', async ({ page }) => {
  await openDesktop(page);
  await page.getByTestId('changes-next-hunk-btn').click();
  await row(page, 'line 70 changed').click();
  await page.getByTestId('changes-comment-input').fill('Why was this needed?');
  await page.getByTestId('changes-revert-hunk-1').click();
  await page.getByTestId('changes-rewind-confirm-btn').click();
  await expect(page.getByTestId('changes-rewind-confirm-sheet')).toHaveCount(0);
  await visible(page, 'changes-comment-input');
  await expect(page.getByTestId('changes-undo-banner')).toHaveCount(0);
  await expect(page.getByTestId('changes-comment-input')).toHaveValue('Why was this needed?');
  await expect(page.getByTestId('changes-comment-hint')).toContainText('这一行已变化');
  await row(page, 'line 5 changed').click();
  await page.getByTestId('changes-comment-save-btn').click();
  await expect(page.locator('[data-testid^="changes-comment-card-"]')).toContainText('Why was this needed?');
  await visible(page, 'changes-undo-banner');
  await visible(page, 'changes-hunk-nav');
});

test('R7: a file without changes after its last revert still leads on to the next file', async ({ page }) => {
  await openDesktop(page, [after, oneChange], FILES[1]);
  await confirmRevert(page, 'line 5 changed');
  await expect(page.getByTestId('changes-no-text-change')).toBeVisible();
  await visible(page, 'changes-undo-banner');
  await page.getByTestId('changes-next-hunk-btn').click();
  await expect(page.getByRole('heading', { name: 'main.rs' })).toBeVisible();
  await expect(page.getByTestId('changes-file-counter')).toHaveText('文件 2 / 2');
});

test('R7: a refused revert or undo says why and what to do, never with a code', async ({ page }) => {
  await openDesktop(page);
  const error = page.getByTestId('changes-rewind-error');
  const confirm = page.getByTestId('changes-rewind-confirm-btn');

  // The AI is running: the same request may be repeated later.
  await onDesk(page, (desk) => { desk.busy = true; });
  await confirmRevert(page, 'line 5 changed');
  await expect(error).toHaveText('AI 正在运行，没有修改任何文件。请等这一轮结束后再试。');
  await expect(confirm).toBeEnabled();
  await page.keyboard.press('Escape');
  await page.getByRole('button', { name: '取消', exact: true }).click();
  await onDesk(page, (desk) => { desk.busy = false; });

  // The file changed between the preview and the confirmation: the page reads it again.
  await row(page, 'line 5 changed').click();
  await page.getByTestId('changes-revert-hunk-0').click();
  await expect(confirm).toBeEnabled();
  await aiEdits(page, after.map((line) => (line === 'line 5 changed' ? 'line 5 changed again' : line)));
  await confirm.click();
  await expect(error).toContainText('没有回退任何内容');
  await expect(confirm).toBeDisabled();
  await page.keyboard.press('Escape');
  await expect(row(page, 'line 5 changed again')).toBeVisible();
  await visible(page, 'changes-hunk-nav');

  // After the revert the AI works on the same file.
  await confirmRevert(page, 'line 5 changed again');
  await onDesk(page, (desk) => { desk.busy = true; });
  await page.getByTestId('changes-undo-rewind-btn').click();
  await confirm.click();
  await expect(error).toContainText('AI 正在运行');
  await onDesk(page, (desk) => { desk.busy = false; });
  await aiEdits(page, oneChange);
  await confirm.click();
  await expect(error).toContainText('没有撤销任何内容');
  await expect(error).toContainText('src/authz.rs');
  await page.keyboard.press('Escape');

  // Another device undid it already: the offer goes away.
  await onDesk(page, (desk) => { desk.undo = null; });
  await page.getByTestId('changes-undo-rewind-btn').click();
  await confirm.click();
  await expect(error).toContainText('已不能撤销');
  await page.keyboard.press('Escape');
  await expect(page.getByTestId('changes-undo-banner')).toHaveCount(0);

  // A state that this version does not know.
  await onDesk(page, (desk) => {
    desk.answers.acp_rewind_checkpoint = { kind: 'acp_hunk_revert_result', payload: { status: 'new_status', reason: 'new_reason', path: 'x' } };
  });
  await confirmRevert(page, 'line 5 changed');
  await expect(error).toContainText('没有回退');
  await expect(error).not.toContainText(/[a-z]+_[a-z]+/);
});

test.describe('in English', () => {
  test.use({ locale: 'en-US' });
  test('R9: a refused revert is explained in English, also for a whole turn', async ({ page }) => {
    await openDesktop(page);
    await onDesk(page, (desk) => { desk.busy = true; });
    await confirmRevert(page, 'line 5 changed');
    await expect(page.getByTestId('changes-rewind-error')).toHaveText('The AI is running. No file was changed. Try again when this turn ends.');

    // For a whole turn the desktop answers with an error in Chinese.
    await openChanges(page, {
      rpcErrors: { acp_rewind_checkpoint: { code: 'invalid_request', message: '当前轮次仍在运行，请等待其结束后再回退或撤销' } },
    });
    await page.getByTestId('changes-more').click();
    await page.getByTestId('changes-more-checkpoints').click();
    await page.getByTestId('changes-checkpoint-preview-turn-1').click();
    await page.getByTestId('changes-rewind-confirm-btn').click();
    await expect(page.getByTestId('changes-rewind-error')).toContainText('The AI is running');
  });
});

test('R7: a note being edited survives a change of its line and does not block the page', async ({ page }) => {
  await openDesktop(page);
  await addNote(page, 'line 70 changed', 'First');
  await editButtons(page).click();
  const input = page.getByTestId('changes-comment-edit-input');
  await input.fill('First, rewritten');
  await aiEdits(page, after.map((line) => (line === 'line 70 changed' ? 'something else' : line)));
  await announce(page);
  await expect(page.getByTestId('changes-stale-comments-banner')).toBeVisible();
  await expect(input).toHaveValue('First, rewritten');
  await visible(page, 'changes-comment-edit-input');

  // Another line does not take the text away; it can be saved and the page goes on.
  await row(page, 'line 5 changed').click();
  await expect(page.getByTestId('changes-comment-hint')).toContainText('还没有保存');
  await visible(page, 'changes-comment-edit-input');
  await page.getByTestId('changes-comment-edit-save-btn').click();
  await expect(page.getByTestId('changes-stale-comments-banner')).toContainText('First, rewritten');
  await visible(page, 'changes-hunk-nav');
  await row(page, 'line 5 changed').click();
  await expect(page.getByTestId('changes-comment-input')).toBeVisible();
});

test('R7: an edited note whose line is folded away keeps its editor', async ({ page }) => {
  await openDesktop(page);
  await addNote(page, 'line 72', 'On a line beside the change');
  await editButtons(page).click();
  await page.getByTestId('changes-comment-edit-input').fill('Still writing');
  await aiEdits(page, oneChange);
  await announce(page);
  await expect(page.getByTestId('changes-hunk-counter')).toHaveCount(0);
  await expect(page.getByTestId('changes-comment-edit-input')).toHaveValue('Still writing');
  await page.getByRole('button', { name: '取消', exact: true }).click();
  await expect(page.getByTestId('changes-hunk-counter')).toHaveText('第 1 / 1 处');
});

test('R7: starting to edit another note does not replace an unsaved text', async ({ page }) => {
  await openDesktop(page);
  await addNote(page, 'line 5 changed', 'First');
  await addNote(page, 'line 70 changed', 'Second');
  const input = page.getByTestId('changes-comment-edit-input');
  // Without a new text the editor simply moves.
  await editButtons(page).first().click();
  await editButtons(page).last().click();
  await expect(input).toHaveValue('Second');
  await editButtons(page).first().click();
  await input.fill('First rewritten');
  await editButtons(page).last().click();
  await expect(input).toHaveValue('First rewritten');
  await visible(page, 'changes-comment-hint');
  await page.getByTestId('changes-comment-edit-save-btn').click();
  await expect(page.locator('[data-testid^="changes-comment-card-"]').first()).toContainText('First rewritten');

  // The same for a new note.
  await row(page, 'line 6').click();
  await page.getByTestId('changes-comment-input').fill('A new one');
  await editButtons(page).last().click();
  await expect(page.getByTestId('changes-comment-input')).toHaveValue('A new one');
  await expect(page.getByTestId('changes-comment-hint')).toContainText('还没有保存');
});

test('R7: leaving a file or the changes keeps an unsaved note', async ({ page }) => {
  await openDesktop(page);
  await row(page, 'line 70 changed').click();
  await page.getByTestId('changes-comment-input').fill('Half a thought');
  await page.getByTestId('changes-diff-back-btn').click();
  await expect(page.getByTestId('changes-file-src/authz.rs')).toContainText('批注未保存');
  await page.getByTestId('changes-file-src/config.rs').click();
  await expect(page.getByTestId('changes-hunk-nav')).toBeVisible();
  await expect(page.getByTestId('changes-comment-input')).toHaveCount(0);
  await page.goBack();
  await page.getByTestId('changes-back-btn').click();
  await page.getByTestId('chat-changes-btn').click();
  await page.getByTestId('changes-file-src/authz.rs').click();
  await expect(page.getByTestId('changes-comment-input')).toHaveValue('Half a thought');
  await visible(page, 'changes-comment-input');
  await page.getByTestId('changes-comment-save-btn').click();
  await expect(page.locator('[data-testid^="changes-comment-card-"]')).toContainText('Half a thought');
  await page.getByTestId('changes-diff-back-btn').click();
  await expect(page.getByTestId('changes-file-src/authz.rs')).not.toContainText('批注未保存');
});

test('R7: at the limit of notes the editor says so, and deleting one makes room', async ({ page }) => {
  await page.addInitScript((excerpt) => {
    const note = (index: number, path: string) => ({
      id: `diff-comment-${index}`, path, side: 'new', line: 5, lineKind: 'add', codeExcerpt: excerpt, body: `Note ${index}`, createdAt: 1,
    });
    localStorage.setItem('cliora:acp-diff-comments', JSON.stringify({
      'host-studio::acp-main': Array.from({ length: 64 }, (_, index) => note(index + 1, index ? 'src/main.rs' : 'src/authz.rs')),
    }));
  }, 'line 5 changed');
  await openDesktop(page);
  await row(page, 'line 6').click();
  await page.getByTestId('changes-comment-input').fill('Number 65');
  await expect(page.getByTestId('changes-comment-hint')).toContainText('最多保存 64 条批注');
  await expect(page.getByTestId('changes-comment-save-btn')).toBeDisabled();
  await page.getByTestId('changes-comment-delete-diff-comment-1').click();
  await expect(page.getByTestId('changes-comment-hint')).toHaveCount(0);
  await page.getByTestId('changes-comment-save-btn').click();
  await expect(page.locator('[data-testid^="changes-comment-card-"]')).toContainText('Number 65');
});

const turnOf = (paths: string[], changedFiles = paths.length) => ({
  acp_list_checkpoints: {
    kind: 'acp_checkpoints',
    payload: { checkpoints: { available: true, reason: null, items: [{ turnId: 't', promptPreview: 'p', createdAtMs: 1, changedFiles, paths }] } },
  },
});
test('R7: "this turn" shows its files, or says why it cannot', async ({ page }) => {
  const choose = async (rpcResults: Record<string, unknown>) => {
    await openChanges(page, { rpcResults: { ...list(), ...rpcResults } });
    await page.getByTestId('changes-scope').click();
    await page.getByTestId('changes-scope-turn').click();
  };
  const rows = page.locator('[data-testid^="changes-file-"]:not([data-testid="changes-file-list"])');
  await choose(turnOf(['src/main.rs']));
  await expect(rows).toHaveCount(1);
  await expect(page.getByTestId('changes-turn-unknown')).toHaveCount(0);

  await choose(turnOf(['gone.rs']));
  await expect(page.getByTestId('changes-empty')).toContainText('本轮改过的文件现在都没有未提交的改动');
  await expect(rows).toHaveCount(0);

  await choose(turnOf([]));
  await expect(page.getByTestId('changes-empty')).toContainText('本轮没有改动文件');

  await choose(turnOf(['src/main.rs'], 300));
  await expect(page.getByTestId('changes-turn-unknown')).toContainText('以下是全部未提交的文件');
  await expect(rows).toHaveCount(PATHS.length);
});

for (const created of [true, false]) {
  test(`R7: a pull request ${created ? 'created' : 'to finish in the browser'} from a dirty tree shows its result and link`, async ({ page }) => {
    const result = {
      created, cliUsed: null, prUrl: created ? 'https://example.com/pull/7' : null,
      fallbackWebUrl: 'https://example.com/compare/feat', branch: 'feat/authz', message: 'internal words',
    };
    await openChanges(page, { rpcResults: { git_create_pr: { kind: 'git_create_pr_result', payload: { result } } } });
    await setGit(page, { unstagedFiles: Array.from({ length: 30 }, (_, index) => ({ path: `src/f${index}.rs`, code: 'M' })) });
    await page.getByTestId('changes-tab-git').click();
    await page.getByTestId('changes-git-more').click();
    await page.getByTestId('changes-git-more-pr').click();
    await page.getByTestId('changes-git-pr-title').fill('Harden authz');
    await page.getByTestId('changes-git-pr-btn').click();
    const answer = page.getByTestId('changes-git-pr-result');
    const link = page.getByTestId('changes-git-pr-link');
    const shown = async () => {
      await expect(answer).toBeInViewport({ ratio: 1 });
      await expect(answer).toContainText(created ? '已为 feat/authz 创建 PR' : 'PR 还没有创建');
      await expect(link).toHaveAttribute('href', created ? /pull\/7/ : /compare\/feat/);
    };
    await shown();
    await expect(page.getByTestId('changes-git-commit-btn')).toBeVisible();

    // The later steps do not lead to a second one.
    await page.getByTestId('changes-git-commit-title').fill('feat: more');
    await page.getByTestId('changes-git-commit-stage-all').click();
    await page.getByTestId('changes-git-commit-btn').click();
    await shown();
    await page.getByTestId('changes-git-push-btn').click();
    await expect(page.getByTestId('changes-git-push-btn')).toHaveCount(0);
    await expect(page.getByTestId('changes-git-pr-btn')).toHaveCount(0);
    await shown();
    expect(await calls(page, 'git_create_pr')).toHaveLength(1);
  });
}

test('R7: a state read during a commit does not replace its result', async ({ page }) => {
  await openDesktop(page, [], null);
  await setGit(page, { stagedFiles: [{ path: 'a.rs', code: 'M' }] });
  await page.getByTestId('changes-tab-git').click();
  await page.getByTestId('changes-git-commit-title').fill('feat: a');
  await onDesk(page, (desk) => {
    desk.hold.git_commit = new Promise<void>((resolve) => { desk.finishCommit = resolve; });
    desk.late.git_delivery_status = new Promise<void>((resolve) => { desk.finishRead = resolve; });
  });
  const reads = (await calls(page, 'git_delivery_status')).length;
  await page.getByTestId('changes-git-commit-btn').click();
  await expect(page.getByTestId('changes-git-commit-btn')).toBeDisabled();
  await announce(page);
  await onDesk(page, (desk) => desk.finishCommit());
  await expect(page.getByTestId('changes-git-push-btn')).toBeVisible();
  // What was announced during the commit is read after it.
  await expect.poll(async () => (await calls(page, 'git_delivery_status')).length).toBeGreaterThan(reads);
  await onDesk(page, (desk) => desk.finishRead());
  // The old answer needs a moment to do harm.
  await page.waitForTimeout(300);
  await expect(page.getByTestId('changes-git-push-btn')).toBeVisible();
  await expect(page.getByTestId('changes-git-commit-btn')).toHaveCount(0);
});

test('R7: the reason of a failed commit stays when the files change', async ({ page }) => {
  await openChanges(page, { rpcErrors: { git_commit: { code: 'invalid_request', message: 'pre-commit hook failed' } } });
  await page.getByTestId('changes-tab-git').click();
  await page.getByTestId('changes-git-file-src/authz.rs').click();
  await page.getByTestId('changes-git-commit-title').fill('feat: a');
  await page.getByTestId('changes-git-commit-btn').click();
  await expect(page.getByTestId('changes-git-error')).toContainText('pre-commit hook failed');
  const reads = (await calls(page, 'git_delivery_status')).length;
  await announce(page);
  await expect.poll(async () => (await calls(page, 'git_delivery_status')).length).toBeGreaterThan(reads);
  await expect(page.getByTestId('changes-git-commit-btn')).toBeEnabled();
  await expect(page.getByTestId('changes-git-error')).toContainText('pre-commit hook failed');
});

test('R7: the back of the system leaves a Git step as the header does', async ({ page }) => {
  await openChanges(page);
  await page.getByTestId('changes-tab-git').click();
  for (const back of [() => page.getByTestId('changes-git-back-btn').click(), () => page.goBack()]) {
    await page.getByTestId('changes-git-more').click();
    await page.getByTestId('changes-git-more-pr').click();
    await expect(page.getByTestId('changes-git-pr-title')).toBeVisible();
    await back();
    await expect(page.getByTestId('changes-git-commit-title')).toBeVisible();
  }
  await page.goBack();
  await expect(page.getByTestId('changes-files-view')).toBeVisible();
});

for (const [method, step] of [['git_commit', 'commit'], ['git_push', 'push']] as const) {
  test(`R7: a ${step} without an answer is checked at once and never called failed`, async ({ page }) => {
    await openDesktop(page, [], null);
    await setGit(page, step === 'commit' ? { stagedFiles: [{ path: 'a.rs', code: 'M' }] } : { ahead: 1 });
    await page.getByTestId('changes-tab-git').click();
    if (step === 'commit') await page.getByTestId('changes-git-commit-title').fill('feat: a');
    await expect(page.getByTestId(`changes-git-${step}-btn`)).toBeEnabled();
    await onDesk(page, (desk, name) => {
      desk.hold[name] = Promise.reject({ code: 'rpc_timeout', message: 'Desktop RPC request timed out', retryable: true });
      desk.hold.git_delivery_status = new Promise<void>((resolve) => { desk.finishRead = resolve; });
    }, method);
    const reads = (await calls(page, 'git_delivery_status')).length;
    await page.getByTestId(`changes-git-${step}-btn`).click();
    const error = page.getByTestId('changes-git-error');
    await expect(error).toContainText('结果未知，正在核对');
    await onDesk(page, (desk) => desk.finishRead());
    await expect(error).toContainText('请核对后再决定是否重试');
    await expect(error).not.toContainText('timed out');
    expect((await calls(page, 'git_delivery_status')).length).toBe(reads + 1);
  });
}

test('R7: an unsaved note stays reachable after its file has left the list', async ({ page }) => {
  await openDesktop(page);
  await row(page, 'line 70 changed').click();
  await page.getByTestId('changes-comment-input').fill('Half a thought');
  await aiEdits(page, before);
  await page.getByTestId('changes-diff-back-btn').click();
  await page.getByTestId('changes-more').click();
  await page.getByTestId('changes-more-refresh').click();
  await expect(page.getByTestId('changes-file-list').getByTestId('changes-file-src/authz.rs')).toHaveCount(0);
  await page.getByTestId('changes-unsaved-notes').getByTestId('changes-file-src/authz.rs').click();
  await expect(page.getByTestId('changes-comment-input')).toHaveValue('Half a thought');
  await page.getByRole('button', { name: '取消', exact: true }).click();
  await page.getByTestId('changes-diff-back-btn').click();
  await expect(page.getByTestId('changes-unsaved-notes')).toHaveCount(0);
});

test('R7: every reason why Git cannot be read is told apart and can be tried again', async ({ page }) => {
  await openDesktop(page, [], null);
  const reasons = { not_found: '工作目录', bare_repo: '裸仓库', git_failed: '没有正常运行', status_truncated: '太多', invalid_repo_root: '仓库路径' };
  for (const [reason, words] of Object.entries(reasons)) {
    await setGit(page, { available: false, reason });
    await page.getByTestId('changes-tab-git').click();
    const state = page.getByTestId('changes-git-unavailable');
    await expect(state).toContainText(words);
    await expect(state.getByRole('button', { name: '重试' })).toBeVisible();
    await page.getByTestId('changes-git-back-btn').click();
  }
  await page.getByTestId('changes-tab-git').click();
  await setGit(page, {});
  await page.getByTestId('changes-git-unavailable').getByRole('button', { name: '重试' }).click();
  await expect(page.getByTestId('changes-git-branch')).toHaveText('feat/authz');
});

test('R7: with the keyboard open on a small phone the note and its save button stay in view after a revert', async ({ page }) => {
  await page.setViewportSize({ width: 360, height: 640 });
  await openDesktop(page);
  await confirmRevert(page, 'line 5 changed');
  await visible(page, 'changes-undo-banner');
  await row(page, 'line 70 changed').click();
  await page.getByTestId('changes-comment-input').fill('Why?');
  // What is left above a keyboard on such a phone.
  await page.setViewportSize({ width: 360, height: 300 });
  await visible(page, 'changes-comment-input');
  await visible(page, 'changes-comment-save-btn');
});
