import { expect, test } from './sharedPage';
import type { Page } from '@playwright/test';
import { agentMessage, installAcpMock, openWorkbench, snapshot, toolItem } from './acpMock';

async function installM1BackendHandlers(page: Page) {
  await page.addInitScript(() => {
    const internals = (window as unknown as {
      __TAURI_INTERNALS__?: { invoke: (cmd: string, args?: Record<string, unknown>) => Promise<unknown> };
    }).__TAURI_INTERNALS__;
    if (!internals) return;
    const baseInvoke = internals.invoke.bind(internals);

    const gitState = {
      staged: [] as Array<{ path: string; code: string; origPath: null }>,
      unstaged: [{ path: 'src/app.ts', code: 'M', origPath: null }],
      untracked: [{ path: 'src/newFile.ts', code: '?', origPath: null }],
      commits: [
        { oid: '1111111111111111111111111111111111111111', shortOid: '1111111', subject: 'chore: initial', author: 'Dev', relativeTime: '2h ago' },
      ],
      pushed: false,
      conflictKept: false,
    };

    const makeGitStatus = () => ({
      indexRevision: (window as any).__indexRevision ?? 'index-a',
      worktreeRevision: 'files-a',
      available: true,
      reason: null,
      repoRoot: 'C:/work',
      branch: 'feat/m1-demo',
      detachedHead: false,
      headOid: gitState.commits[0].oid,
      upstream: gitState.pushed ? 'origin/feat/m1-demo' : null,
      remoteName: 'origin',
      remoteUrl: 'https://github.com/acme/cliora.git',
      ahead: gitState.pushed ? 0 : 1,
      behind: 0,
      inProgressOp: gitState.conflictKept ? 'merge' : null,
      isLinkedWorktree: true,
      mainCheckout: 'C:/work-main',
      defaultBaseBranch: 'main',
      stagedFiles: [...gitState.staged],
      unstagedFiles: [...gitState.unstaged],
      untrackedFiles: [...gitState.untracked],
      conflictedFiles: gitState.conflictKept || (window as any).__stashConflict ? ['conflicted.ts'] : [],
      recentCommits: [...gitState.commits],
      prCli: null,
      webPrUrl: 'https://github.com/acme/cliora/compare/main...feat%2Fm1-demo?expand=1',
    });

    const m1Calls: Array<{ cmd: string; args: Record<string, unknown> }> = [];
    (window as unknown as { __M1_CALLS__?: typeof m1Calls }).__M1_CALLS__ = m1Calls;

    internals.invoke = async (cmd: string, args: Record<string, unknown> = {}) => {
      if (cmd.startsWith('git_delivery_') || cmd.startsWith('workspace_')) {
        m1Calls.push({ cmd, args });
      }
      if (cmd === 'git_delivery_status') return makeGitStatus();
      if (cmd === 'git_delivery_draft_commit') {
        return {
          title: 'feat(src): update app.ts',
          body: 'Changes (2 files, +14 / -2):\n- src/app.ts\n- src/newFile.ts',
          promptForAgent: '请根据当前 Git 变更润色提交说明',
        };
      }
      if (cmd === 'git_delivery_stage') {
        const paths = (args.paths as string[] | null) ?? null;
        if (!paths) {
          gitState.staged = [...gitState.staged, ...gitState.unstaged, ...gitState.untracked.map((f) => ({ ...f, code: 'A' }))];
          gitState.unstaged = [];
          gitState.untracked = [];
        } else {
          for (const p of paths) {
            const uIdx = gitState.unstaged.findIndex((f) => f.path === p);
            if (uIdx >= 0) {
              gitState.staged.push(gitState.unstaged.splice(uIdx, 1)[0]);
            }
            const tIdx = gitState.untracked.findIndex((f) => f.path === p);
            if (tIdx >= 0) {
              gitState.staged.push({ ...gitState.untracked.splice(tIdx, 1)[0], code: 'A' });
            }
          }
        }
        return makeGitStatus();
      }
      if (cmd === 'git_delivery_unstage') {
        const paths = (args.paths as string[] | null) ?? null;
        if (!paths) {
          gitState.unstaged = [...gitState.unstaged, ...gitState.staged];
          gitState.staged = [];
        } else {
          for (const p of paths) {
            const idx = gitState.staged.findIndex((f) => f.path === p);
            if (idx >= 0) gitState.unstaged.push(gitState.staged.splice(idx, 1)[0]);
          }
        }
        return makeGitStatus();
      }
      if (cmd === 'git_delivery_commit') {
        const req = args.request as { title: string; stageAll?: boolean };
        if (req.stageAll) {
          gitState.staged = [...gitState.staged, ...gitState.unstaged, ...gitState.untracked];
          gitState.unstaged = [];
          gitState.untracked = [];
        }
        gitState.staged = [];
        gitState.commits.unshift({
          oid: '2222222222222222222222222222222222222222',
          shortOid: '2222222',
          subject: req.title,
          author: 'Dev',
          relativeTime: 'just now',
        });
        return {
          oid: '2222222222222222222222222222222222222222',
          shortOid: '2222222',
          title: req.title,
          status: makeGitStatus(),
        };
      }
      if (cmd === 'git_delivery_merge_worktree') {
        const req = args.request as { mode: string; targetBranch?: string; keepConflicts?: boolean };
        if (!req.keepConflicts) {
          return {
            outcome: 'conflictAborted',
            mode: req.mode,
            sourceBranch: 'feat/m1-demo',
            targetBranch: req.targetBranch || 'main',
            conflictedFiles: ['src/app.ts'],
            conflictDirectory: null,
            aborted: true,
            agentHandoffPrompt: '请协助解决 src/app.ts 冲突',
            message: '合并遇到冲突，已自动安全中止并保持目标主分支干净',
            status: makeGitStatus(),
          };
        }
        gitState.conflictKept = true;
        return {
          outcome: 'conflictKept',
          mode: req.mode,
          sourceBranch: 'feat/m1-demo',
          targetBranch: req.targetBranch || 'main',
          conflictedFiles: ['src/app.ts'],
          conflictDirectory: 'C:/work',
          aborted: false,
          agentHandoffPrompt: '请协助解决 src/app.ts 冲突',
          message: '已在当前工作树保留合并冲突状态',
          status: makeGitStatus(),
        };
      }
      if (cmd === 'git_delivery_push') {
        gitState.pushed = true;
        return {
          remote: 'origin',
          branch: 'feat/m1-demo',
          upstream: 'origin/feat/m1-demo',
          remoteUrl: 'https://github.com/acme/cliora.git',
          webPrUrl: 'https://github.com/acme/cliora/compare/main...feat%2Fm1-demo?expand=1',
          output: 'To origin feat/m1-demo',
          status: makeGitStatus(),
        };
      }
      if (cmd === 'workspace_list_tree') {
        const rel = (args.relativePath as string | null) ?? '';
        const query = (args.query as string | null) ?? '';
        if (query) {
          return {
            root: 'C:/work',
            relativePath: '',
            entries: [{ name: 'app.ts', path: 'src/app.ts', kind: 'file', sizeBytes: 128, hasChildren: null }],
            truncated: false,
            showHidden: Boolean(args.showHidden),
          };
        }
        if (rel === 'src') {
          return {
            root: 'C:/work',
            relativePath: 'src',
            entries: [
              { name: 'app.ts', path: 'src/app.ts', kind: 'file', sizeBytes: 128, hasChildren: null },
              { name: 'logo.png', path: 'src/logo.png', kind: 'file', sizeBytes: 4096, hasChildren: null },
            ],
            truncated: false,
            showHidden: Boolean(args.showHidden),
          };
        }
        return {
          root: 'C:/work',
          relativePath: '',
          entries: [
            { name: 'src', path: 'src', kind: 'dir', sizeBytes: null, hasChildren: true },
            { name: 'README.md', path: 'README.md', kind: 'file', sizeBytes: 64, hasChildren: null },
          ],
          truncated: false,
          showHidden: Boolean(args.showHidden),
        };
      }
      if (cmd === 'workspace_read_file') {
        const rel = String(args.relativePath ?? '');
        if (rel.endsWith('.png')) {
          return {
            path: rel,
            status: 'binary',
            content: null,
            sizeBytes: 4096,
            totalLines: null,
            startLine: null,
            endLine: null,
            truncated: false,
            language: null,
            reason: '二进制文件，暂不支持源码预览',
          };
        }
        const lines = Array.from({ length: 30 }, (_, i) => `export const line${i + 1} = ${i + 1};`);
        return {
          path: rel,
          status: 'ok',
          content: lines.join('\n'),
          sizeBytes: 640,
          totalLines: 30,
          startLine: 1,
          endLine: 30,
          truncated: false,
          language: 'typescript',
          reason: null,
        };
      }
      return baseInvoke(cmd, args);
    };
  });
}

function m1Snapshot() {
  return snapshot({
    id: 'a1',
    directory: 'C:/work',
    timeline: [
      { kind: 'message', id: 'u1', role: 'user', text: '修改 src/app.ts', truncated: false, turnId: 'turn-1', subagent: null },
      toolItem('call-edit-a', {
        title: '编辑 src/app.ts',
        toolKind: 'edit',
        status: 'completed',
        content: [{ type: 'diff', path: 'C:/work/src/app.ts', oldText: 'const a = 1;\n', newText: 'const a = 2;\n' }],
        locations: [{ path: 'C:/work/src/app.ts', line: 1 }],
        turnId: 'turn-1',
      }),
      agentMessage('m1', '已完成修改。', { turnId: 'turn-1' }),
      { kind: 'turn', id: 'end-1', reason: 'end_turn', turnId: 'turn-1' },
    ],
  });
}

test('R1 Git Delivery Panel: stage, rule prefill commit, safe conflict abort + explicit keep-and-handoff, safe push & web PR fallback', async ({ page }) => {
  await installAcpMock(page, { conversations: [m1Snapshot()] });
  await installM1BackendHandlers(page);
  await openWorkbench(page);

  await page.locator('[data-tool="inspector"]').click();
  const inspector = page.locator('[data-acp-inspector]');
  await expect(inspector).toBeVisible();

  await inspector.locator('[data-acp-inspector-git-delivery-toggle]').click();
  const panel = inspector.locator('[data-git-delivery-panel]');
  await expect(panel).toBeVisible();
  await expect(panel.locator('[data-git-delivery-branch]')).toContainText('feat/m1-demo');

  // stash apply can leave unmerged paths without a merge in progress.
  await panel.locator('[data-git-stage-all]').click();
  await page.evaluate(() => { (window as any).__stashConflict = true; });
  await page.locator('[data-git-confirm] [data-confirm]').click();
  await expect(panel.locator('[data-git-delivery-error]')).toContainText(/冲突|conflicting/i);
  expect(await page.evaluate(() => (window as any).__M1_CALLS__.filter((c: any) => c.cmd === 'git_delivery_stage'))).toHaveLength(0);
  await page.evaluate(() => { (window as any).__stashConflict = false; });

  // Local rule prefill populates title without API key
  await expect(panel.locator('[data-git-commit-title]')).toHaveValue('feat(src): update app.ts');

  // Per-file stage and commit
  await panel.locator('[data-git-stage-file="src/app.ts"]').click();
  await expect(panel.locator('[data-git-staged-file="src/app.ts"]')).toBeVisible();
  await panel.locator('[data-git-commit-submit]').click();
  await page.evaluate(() => { (window as any).__indexRevision = 'index-b'; });
  await page.locator('[data-git-confirm] [data-confirm]').click();
  await expect(panel.locator('[data-git-delivery-error]')).toBeVisible();
  expect(await page.evaluate(() => (window as any).__M1_CALLS__.filter((c: any) => c.cmd === 'git_delivery_commit'))).toHaveLength(0);
  await page.evaluate(() => { (window as any).__indexRevision = 'index-a'; });
  await panel.locator('[data-git-commit-submit]').click();
  await page.locator('[data-git-confirm] [data-confirm]').click();
  await expect(panel.locator('[data-git-delivery-notice]')).toContainText('2222222');

  // Push & PR tab: safe push + web PR fallback (since prCli is null)
  await panel.locator('[data-git-delivery-tab="pr"]').click();
  await panel.locator('[data-git-push-run]').click();
  await page.locator('[data-git-confirm] [data-confirm]').click();
  await expect(panel.locator('[data-git-delivery-notice]')).toContainText('origin');
  await expect(panel.locator('[data-git-open-web-pr]')).toBeVisible();

  // Merge tab: conflict auto-aborts and lists conflict file, then explicit secondary handoff keeps conflicts
  await panel.locator('[data-git-delivery-tab="merge"]').click();
  await panel.locator('[data-git-merge-run]').click();
  await page.locator('[data-git-confirm] [data-confirm]').click();
  await expect(panel.locator('[data-git-conflict-aborted]')).toBeVisible();
  await expect(panel.locator('[data-git-conflict-files]')).toContainText('src/app.ts');

  await panel.locator('[data-git-keep-conflicts-handoff]').click();
  await page.locator('[data-git-confirm] [data-confirm]').click();
  await expect(panel.locator('[data-git-conflict-kept]')).toBeVisible();
  // A kept conflict prevents publishing until the worktree has been resolved.
  await panel.locator('[data-git-delivery-tab="pr"]').click();
  await expect(panel.locator('[data-git-push-run]')).toBeDisabled();
});

test('R3 Workspace File Browser: lazy tree, binary guard, code viewer, and @path:L12-L25 composer insertion', async ({ page }) => {
  await installAcpMock(page, { conversations: [m1Snapshot()] });
  await installM1BackendHandlers(page);
  await openWorkbench(page);

  await page.locator('[data-tool="inspector"]').click();
  const inspector = page.locator('[data-acp-inspector]');
  await inspector.getByRole('tab', { name: '文件', exact: true }).click();

  const browser = inspector.locator('[data-acp-file-browser]');
  await expect(browser).toBeVisible();
  await expect(browser.locator('[data-workspace-entry="src"]')).toBeVisible();

  // Expand lazy directory src/
  await browser.locator('[data-workspace-entry="src"]').click();
  await expect(browser.locator('[data-workspace-entry="src/app.ts"]')).toBeVisible();
  await expect(browser.locator('[data-workspace-entry="src/logo.png"]')).toBeVisible();

  // Binary file guard
  await browser.locator('[data-workspace-entry="src/logo.png"]').click();
  await expect(inspector.locator('[data-acp-file-status="binary"]')).toBeVisible();
  await inspector.locator('[data-acp-file-back]').click();

  // Open source file, select line range L12-L25, insert into ACP composer
  await browser.locator('[data-workspace-entry="src/app.ts"]').click();
  const viewer = inspector.locator('[data-acp-file-viewer="src/app.ts"]');
  await expect(viewer).toBeVisible();
  await viewer.locator('[data-file-line-num="12"]').click();
  await viewer.locator('[data-file-line-num="25"]').click({ modifiers: ['Shift'] });
  await expect(viewer.locator('[data-acp-file-selection-ref]')).toHaveText('@src/app.ts:L12-L25');

  await viewer.locator('[data-acp-file-insert-ref]').click();
  const composerInput = page.locator('[data-acp-body="a1"] textarea').first();
  await expect(composerInput).toHaveValue(/@src\/app\.ts:L12-L25/);
});

test('R4 Workbench Cmd+K / Ctrl+K Command Palette & Inspector Follow Mode toggle', async ({ page }) => {
  await installAcpMock(page, { conversations: [m1Snapshot()] });
  await installM1BackendHandlers(page);
  await openWorkbench(page);
  await expect(page.locator('[data-acp-body="a1"]')).toBeVisible();

  // Open workbench command palette via Ctrl+K (Linux/Windows Playwright)
  await page.keyboard.press('Control+k');
  const palette = page.locator('[data-workbench-command-palette]');
  await expect(palette).toBeVisible();

  // Filter for Follow Mode action and trigger with Enter
  const input = palette.locator('[data-wb-palette-input]');
  await input.fill('Follow');
  await expect(palette.locator('[data-wb-palette-item="action:toggle-follow"]')).toBeVisible();
  await page.keyboard.press('Enter');

  // Inspector opens and Follow Mode is active
  await expect(palette).toBeHidden();
  const inspector = page.locator('[data-acp-inspector]');
  await expect(inspector).toBeVisible();
  await expect(inspector.locator('[data-acp-follow-toggle]')).toHaveAttribute('aria-pressed', 'true');

  // Switching tab manually pauses Follow Mode and shows 1-click Resume Follow cue
  await inspector.getByRole('tab', { name: '文件', exact: true }).click();
  await expect(inspector.locator('[data-acp-follow-paused]')).toBeVisible();
  await inspector.locator('[data-acp-follow-resume]').click();
  await expect(inspector.locator('[data-acp-follow-paused]')).toBeHidden();
});
