import type { Page } from '@playwright/test';
import { expect, test } from './sharedPage';
import { agentMessage, installAcpMock, openWorkbench as openAcpWorkbench, snapshot, toolItem } from './acpMock';
import { installPlatformFixture, installWorkbenchMock, openWorkbench } from './workbenchMock';
import { stageMenuAction } from './stageMenu';

async function openStageMoreMenu(page: Page) {
  await page.locator('[data-tool="more"]').click();
  const root = page.locator('[data-workbench-menu="root"]');
  await expect(root).toBeVisible();
  return root;
}

async function openStageMoreSubmenu(page: Page) {
  const root = await openStageMoreMenu(page);
  await root.locator('[data-workbench-menu-more]').click();
  const submenu = page.locator('[data-workbench-menu="submenu"]');
  await expect(submenu).toBeVisible();
  return submenu;
}

function userMessage(id: string, text: string, turnId = 't1') {
  return { kind: 'message' as const, id, role: 'user' as const, text, turnId, subagent: null };
}

test.beforeEach(async ({ page }) => {
  await installPlatformFixture(page);
});

test('R1: Home project card prefills Worktree launcher with inline controls, @/slash/attachments guard, and streaming prepare logs + skip-open recovery', async ({ page }) => {
  await page.addInitScript(() => {
    Object.assign(window, {
      __projects: [
        { id: 'p-shop', name: 'Shop', path: 'C:/repos/shop', available: true, preferredTool: 'codex', lastOpened: 100, modelOverrides: {}, selectedProfiles: {}, appliedProfiles: {} },
      ],
      __basePreview: {
        kind: 'default',
        reference: 'origin/main',
        commit: 'c0ffee1c0ffee1c0ffee1c0ffee1c0ffee1c0ff',
        shortCommit: 'c0ffee1',
        candidates: ['origin/main', 'main', 'origin/develop'],
        available: true,
      },
      __workspaceFiles: ['src/App.tsx', 'src/features/shop.ts', 'README.md'],
      __workspaceGitChanges: {
        available: true,
        branch: 'main',
        files: [{ path: 'src/App.tsx', status: 'modified', unstaged: true, additions: 4, deletions: 1 }],
        truncated: false,
      },
      __copyFiles: ['.env.local'],
      __prepareCommand: 'npm ci',
      __worktreeScript: [
        { event: { stage: 'creating', worktreePath: 'C:/repos/.worktrees/shop-feat', branch: 'feat-shop' } },
        { event: { stage: 'preparing', worktreePath: 'C:/repos/.worktrees/shop-feat', branch: 'feat-shop', copySummary: { copied: ['.env.local'], skipped: [{ path: '../outside', status: 'skipped_unsafe', reason: 'Path escapes main checkout' }] }, logLine: 'npm warn deprecated pkg@1.0.0' } },
        { event: { stage: 'preparing', worktreePath: 'C:/repos/.worktrees/shop-feat', branch: 'feat-shop', copySummary: null, logLine: 'ERR! prepare script exited with code 1' } },
        { event: { stage: 'failed', worktreePath: 'C:/repos/.worktrees/shop-feat', branch: 'feat-shop', copySummary: null, error: '准备命令执行失败（exit 1）' }, fail: '准备命令执行失败（exit 1）' },
      ],
    });
  });

  await installWorkbenchMock(page);
  await page.goto('/');

  // Navigate to Home and click "New Worktree thread" on the local project card.
  await page.getByRole('navigation', { name: '页面' }).getByRole('button', { name: '首页', exact: true }).click();
  const worktreeBtn = page.locator('[data-home-worktree-launch="p-shop"]');
  await expect(worktreeBtn).toBeVisible();
  await worktreeBtn.click();

  // Workbench launcher opens prefilled in Worktree mode with inline controls visible.
  const launcher = page.locator('[data-workbench-launcher]');
  await expect(launcher).toBeVisible();
  await expect(launcher.locator('[data-launcher-inline-worktree]')).toBeVisible();
  await expect(launcher.locator('[data-launcher-inline-base]')).toHaveAttribute('data-value', 'origin/main');

  // Edit inline copy-files list interactively with Enter key (must NOT strip trailing newline!).
  // The branch dropdown takes a typed name that no existing branch uses.
  await launcher.locator('[data-launcher-inline-branch]').click();
  await page.locator('[data-select-panel] input').fill('feat-shop');
  await page.locator('[data-select-panel] input').press('Enter');
  await expect(launcher.locator('[data-launcher-inline-branch]')).toHaveAttribute('data-value', 'feat-shop');
  await launcher.locator('[data-launcher-inline-copy-toggle]').click();
  const copyInput = launcher.locator('[data-launcher-inline-copy-input]');
  await copyInput.click();
  await copyInput.fill('');
  await copyInput.pressSequentially('.env.local');
  await copyInput.press('Enter');
  await expect(copyInput).toHaveValue('.env.local\n');
  await copyInput.pressSequentially('.env.test');
  await expect(copyInput).toHaveValue('.env.local\n.env.test');

  // Test `/` slash hints in launcher textarea.
  const input = launcher.locator('[data-launcher-input]');
  await input.click();
  await input.fill('/pl');
  await expect(launcher.locator('[data-launcher-slash-menu]')).toBeVisible();
  await launcher.locator('[data-launcher-slash-menu] [role="option"]').first().click();
  await expect(input).toHaveValue(/\/plan /);

  // Test `@` workspace files & Git changes mention.
  await input.fill('Check @shop');
  const mentionMenu = launcher.locator('[data-launcher-mention-menu]');
  await expect(mentionMenu).toBeVisible();
  await expect(mentionMenu).toContainText('src/features/shop.ts');
  await mentionMenu.getByRole('option', { name: /src\/features\/shop\.ts/ }).click();
  await expect(input).toHaveValue('Check @src/features/shop.ts ');

  // Attach a file in terminal mode -> blocked with explicit warning (never silently dropped).
  await launcher.locator('input[type="file"]').setInputFiles({
    name: 'diagram.png',
    mimeType: 'image/png',
    buffer: Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
  });
  await expect(launcher.locator('[data-launcher-attachments]')).toBeVisible();
  await expect(launcher.locator('[data-launcher-attachments-blocked]')).toBeVisible();
  await expect(launcher.locator('[data-launcher-submit]')).toBeDisabled();

  // Remove the image attachment so terminal worktree launch can proceed.
  await launcher.locator('[data-launcher-attachments] [data-launcher-attach-remove]').first().click();
  await expect(launcher.locator('[data-launcher-attachments-blocked]')).toHaveCount(0);
  await expect(launcher.locator('[data-launcher-submit]')).toBeEnabled();

  // Submit explicit Worktree launch -> saves copy-files and streams prepare logs + copySummary.
  await launcher.locator('[data-launcher-submit]').click();
  const opBanner = page.locator('[data-worktree-op]').first();
  await expect(opBanner).toBeVisible();
  await expect(opBanner).toHaveAttribute('data-stage', 'failed');
  await expect(opBanner.locator('[data-worktree-copy-summary]')).toContainText('已复制 1 个忽略文件');
  await expect(opBanner.locator('[data-worktree-copy-summary]')).toContainText('跳过 1 个');
  // Per-file copy/skip details and rejection reasons stay visible even after later events carry copySummary: null.
  const copyDetails = opBanner.locator('[data-worktree-copy-details]');
  await expect(copyDetails).toBeVisible();
  await expect(copyDetails.locator('[data-copy-status="copied"]')).toContainText('.env.local');
  await expect(copyDetails.locator('[data-copy-status="skipped_unsafe"]')).toContainText('../outside');
  await expect(copyDetails.locator('[data-copy-status="skipped_unsafe"]')).toContainText('Path escapes main checkout');

  // Expand streaming prepare logs.
  await opBanner.locator('[data-worktree-logs] button').click();
  await expect(opBanner.locator('pre')).toContainText('ERR! prepare script exited with code 1');

  // Verify copy-files were persisted before creation.
  const copySaves = await page.evaluate(() => (window as unknown as { __copyFilesSaves?: Array<{ paths: string[] }> }).__copyFilesSaves ?? []);
  expect(copySaves.at(-1)?.paths).toEqual(['.env.local', '.env.test']);

  // Click "Skip prepare & open thread" -> opens directly in the created worktree with worktreeIntent: 'given'.
  await opBanner.locator('[data-worktree-skip-open]').click();
  await expect.poll(async () => page.evaluate(() => {
    const launches = (window as unknown as { __launches?: Array<{ worktreeIntent?: string; directory?: string }> }).__launches ?? [];
    return launches.at(-1);
  })).toMatchObject({
    worktreeIntent: 'given',
    directory: 'C:/repos/.worktrees/shop-feat',
  });
});

test('R2: Sidebar groups linked worktrees under canonical main checkout, removes redundant kind/status filter pills while keeping search, and wires cross-session ACP search preserving Secret placeholders', async ({ page }) => {
  const secretToken = '{{cliora-secret:12345678-1234-4123-8123-123456789abc}}';
  const snapMain = snapshot({
    id: 'acp-main',
    directory: 'C:/repos/cliora',
    info: { title: 'Main checkout chat' },
    timeline: [
      userMessage('u1', `Deploy token=${secretToken} using canary-alpha pipeline`),
      agentMessage('a1', 'Canary pipeline configured cleanly.'),
    ],
  });
  const snapWt = snapshot({
    id: 'acp-wt',
    directory: 'C:/repos/.worktrees/cliora-feat',
    info: { title: 'Feature worktree chat' },
    timeline: [
      userMessage('u2', 'Investigate canary-alpha regression in worker'),
      agentMessage('a2', 'Found stale canary-alpha flag.'),
    ],
  });

  await installAcpMock(page, {
    conversations: [snapMain, snapWt],
    sessions: [
      { id: 'pty-term', toolId: 'codex', projectId: null, directory: 'C:/repos/cliora', mode: 'normal', running: true, exitCode: null, startedAt: Date.now() - 10_000 },
    ],
  });
  await page.addInitScript(() => {
    const origInvoke = (window as unknown as { __TAURI_INTERNALS__: { invoke: (cmd: string, args?: Record<string, unknown>) => Promise<unknown> } }).__TAURI_INTERNALS__.invoke;
    (window as unknown as { __TAURI_INTERNALS__: { invoke: (cmd: string, args?: Record<string, unknown>) => Promise<unknown> } }).__TAURI_INTERNALS__.invoke = async (cmd, args) => {
      if (cmd === 'resolve_git_roots') {
        return {
          'C:/repos/cliora': { mainCheckout: 'C:/repos/cliora', repository: 'cliora', branch: 'main', isWorktree: false },
          'C:/repos/.worktrees/cliora-feat': { mainCheckout: 'C:/repos/cliora', repository: 'cliora', branch: 'feat/canary', worktree: 'cliora-feat', isWorktree: true },
        };
      }
      if (cmd === 'workbench_git_context') {
        const sid = (args as { sessionId?: string } | undefined)?.sessionId;
        if (sid === 'acp-wt') {
          return { repository: 'cliora', branch: 'feat/canary', commit: 'abc1234', worktree: 'cliora-feat' };
        }
        return { repository: 'cliora', branch: 'main', commit: 'def5678', worktree: null };
      }
      return origInvoke(cmd, args);
    };
  });

  await openAcpWorkbench(page);

  // R2: Both main checkout and linked worktree collapse into ONE canonical repo group ("cliora"),
  // while per-row branch/worktree badges stay removed from the sidebar and preserved in the top-bar Git chip.
  const groups = page.locator('[data-group^="dir:"]');
  await expect(groups).toHaveCount(1);
  const wtRow = page.locator('[data-session-id="acp-wt"]');
  await expect(wtRow).toBeVisible();
  await expect(wtRow.locator('[data-rail-worktree]')).toHaveCount(0);
  await expect(wtRow.locator('[data-rail-branch]')).toHaveCount(0);

  await wtRow.click();
  await expect(page.locator('[data-stage-git-chip]')).toContainText('feat/canary');

  // R2: Type and status filter bars are removed from the sidebar, keeping space for groups and always-reachable search.
  await expect(page.locator('[data-rail-kind-filter]')).toHaveCount(0);
  await expect(page.locator('[data-rail-status-filter]')).toHaveCount(0);

  // Rail search is visible even with only 3 sessions (< 4) and filters sessions cleanly.
  const railSearch = page.getByRole('searchbox', { name: /搜索会话/ });
  await expect(railSearch).toBeVisible();
  await railSearch.fill('Feature worktree');
  await expect(page.locator('[data-session-id="acp-wt"]')).toBeVisible();
  await expect(page.locator('[data-session-id="acp-main"]')).toHaveCount(0);
  await railSearch.fill('');
  await expect(page.locator('[data-session-id="acp-main"]')).toBeVisible();

  // Even when a session exits with failure, no redundant status filter bar appears and removing it works cleanly.
  await page.evaluate(() => {
    const w = window as unknown as { __acpEmit?: (event: string, payload: unknown) => void };
    w.__acpEmit?.('cliora:session-exit', { sessionId: 'pty-term', exitCode: 1 });
  });
  await expect(page.locator('[data-rail-status-filter]')).toHaveCount(0);
  const ptyRow = page.locator('[data-session-id="pty-term"]').locator('..');
  await ptyRow.hover();
  await ptyRow.getByRole('button', { name: /移除|关闭/ }).click();
  await expect(page.locator('[data-session-id="pty-term"]')).toHaveCount(0);
  await expect(page.locator('[data-session-id="acp-main"]')).toBeVisible();

  // Select ACP chat and open Find overlay via the stage More menu, verify toggle-close via stage More menu, then reopen for cross-session search.
  await page.locator('[data-session-id="acp-main"]').click();
  const stageMenu = await openStageMoreMenu(page);
  await expect(stageMenu.locator('[data-stage-menu-find]')).toHaveAttribute('aria-pressed', 'false');
  await stageMenu.locator('[data-stage-menu-find]').click();
  const findPanel = page.locator('[role="search"][data-find-mode]');
  await expect(findPanel).toHaveAttribute('data-find-mode', 'current');

  // R3: Clicking the checked Find item in the stage More menu closes the open Find overlay.
  const openFindMenu = await openStageMoreMenu(page);
  await expect(openFindMenu.locator('[data-stage-menu-find]')).toHaveAttribute('aria-pressed', 'true');
  await openFindMenu.locator('[data-stage-menu-find]').click();
  await expect(findPanel).toHaveCount(0);

  // Reopen Find overlay via the stage More menu for cross-session search.
  const reopenFindMenu = await openStageMoreMenu(page);
  await reopenFindMenu.locator('[data-stage-menu-find]').click();
  await expect(findPanel).toHaveAttribute('data-find-mode', 'current');

  await findPanel.locator('[data-find-mode-btn="all"]').click();
  await expect(findPanel).toHaveAttribute('data-find-mode', 'all');
  await findPanel.getByRole('searchbox').fill('canary-alpha');

  const crossResults = findPanel.locator('[data-cross-find-results]');
  await expect(crossResults).toBeVisible();
  await expect(crossResults.locator('[data-cross-group="acp-main"]')).toBeVisible();
  await expect(crossResults.locator('[data-cross-group="acp-wt"]')).toBeVisible();
  // Secret placeholder is preserved verbatim in the excerpt (never expanded or sliced).
  await expect(crossResults.locator('[data-cross-group="acp-main"]')).toContainText(secretToken);

  // Clicking a hit from the other session switches to that session and activates that hit.
  await crossResults.locator('[data-cross-hit="acp-wt:u2"]').click();
  await expect(page.locator('[data-session-id="acp-wt"]')).toHaveAttribute('aria-selected', 'true');
  const activePane = page.locator('[data-pane-session="acp-wt"]');
  await expect(activePane.locator('[data-find-hit="active"]')).toContainText('Investigate canary-alpha regression in worker');

  // Clicking a second hit in the ALREADY-ACTIVE session must still invoke revealMatch()!
  await crossResults.locator('[data-cross-hit="acp-wt:a2"]').click();
  await expect(activePane.locator('[data-find-hit="active"]')).toContainText('Found stale canary-alpha flag.');

  // Clicking back to the first hit in the same active session moves the active highlight back.
  await crossResults.locator('[data-cross-hit="acp-wt:u2"]').click();
  await expect(activePane.locator('[data-find-hit="active"]')).toContainText('Investigate canary-alpha regression in worker');
});

test('R3: Global Inbox aggregates local + SSH remote attention/done items, jumps across hosts, and marks only completed-unread read without altering Dock badge rules', async ({ page }) => {
  const remotePendingAcp = snapshot({
    id: 'acp-remote-1',
    toolId: 'codex',
    projectId: 'remote:rp1',
    directory: '/srv/app',
    state: 'waiting_permission',
    pending: ['perm-1'],
    info: { title: 'Prod deploy approval' },
    timeline: [
      userMessage('u-r1', 'Deploy release to staging'),
      toolItem('tool-r1', {
        title: 'Run deploy script',
        status: 'pending',
        permission: {
          requestId: 'perm-1',
          options: [{ optionId: 'allow', name: 'Allow', kind: 'allow_once' }],
        },
      }),
    ],
  });

  await page.addInitScript(({ remoteSnap }) => {
    Object.assign(window, {
      __sshEnabled: true,
      __remoteTargets: [
        { id: 'ssh-prod', name: 'Prod Box', host: 'prod.internal', port: 22, user: 'ops', authMethod: 'key', identityFile: null, sshConfig: null, defaultPath: '/srv/app', enabled: true, createdAt: 1, updatedAt: 1 },
      ],
      __moreSessions: [
        { id: 's-bg', toolId: 'claude_code', projectId: null, directory: 'C:/work/bg', mode: 'normal', running: true, exitCode: null, startedAt: Date.now() - 20_000 },
      ],
      __remoteAcpSnap: remoteSnap,
    });
  }, { remoteSnap: remotePendingAcp });

  await installWorkbenchMock(page);
  await page.addInitScript(() => {
    const origInvoke = (window as unknown as { __TAURI_INTERNALS__: { invoke: (cmd: string, args?: Record<string, unknown>) => Promise<unknown> } }).__TAURI_INTERNALS__.invoke;
    (window as unknown as { __TAURI_INTERNALS__: { invoke: (cmd: string, args?: Record<string, unknown>) => Promise<unknown> } }).__TAURI_INTERNALS__.invoke = async (cmd, args) => {
      if (cmd === 'replay_workbench_session') {
        const replayed = ((window as unknown as { __replayedIds?: string[] }).__replayedIds ??= []);
        if (typeof args?.sessionId === 'string' && !replayed.includes(args.sessionId)) replayed.push(args.sessionId);
        return origInvoke(cmd, args);
      }
      if (cmd === 'workbench_git_context') {
        if (args?.sessionId === 'acp-remote-1') return { branch: 'release/v2', commit: null, worktree: null, repository: 'prod-api' };
        return { branch: 'main', commit: null, worktree: null, repository: 'local' };
      }
      if (cmd === 'list_remote_projects') {
        return [{ id: 'rp1', targetId: 'ssh-prod', name: 'prod-api', path: '/srv/app', preferredTool: 'codex', updatedAt: 1 }];
      }
      if (cmd === 'list_acp_sessions') {
        const snap = (window as unknown as { __remoteAcpSnap?: unknown }).__remoteAcpSnap;
        return snap ? [snap] : [];
      }
      if (cmd === 'acp_session' && args?.sessionId === 'acp-remote-1') {
        return (window as unknown as { __remoteAcpSnap?: unknown }).__remoteAcpSnap;
      }
      return origInvoke(cmd, args);
    };
  });

  await page.goto('/');
  await page.getByRole('navigation', { name: '页面' }).getByRole('button', { name: '工作台', exact: true }).click();
  await expect(page.locator('[data-session-id="s1"]')).toBeVisible();
  await expect(page.locator('[data-session-id="s-bg"]')).toBeVisible();
  // Deterministically wait for background terminal s-bg to finish its initial replay before emitting new output.
  await expect.poll(async () => page.evaluate(() => (window as unknown as { __replayedIds?: string[] }).__replayedIds ?? [])).toContain('s-bg');
  await page.evaluate(() => {
    const w = window as unknown as { __output: (text: string, sessionId?: string) => void };
    w.__output('background done\r\n', 's-bg');
  });
  await expect(page.locator('[data-session-id="s-bg"]')).toHaveAttribute('title', /./);

  // Open Global Inbox via trigger button.
  const trigger = page.locator('[data-inbox-trigger]').first();
  await expect(trigger).toBeVisible();
  await trigger.click();
  const popover = page.locator('[data-global-inbox]');
  await expect(popover).toBeVisible();

  // Remote blocking ACP item appears with host tag, Git branch, and waiting elapsed time even while viewing local host!
  const blockingSection = popover.locator('[data-inbox-section="blocking"]');
  await expect(blockingSection).toBeVisible();
  await expect(blockingSection).toContainText('Prod Box');
  await expect(blockingSection).toContainText('Prod deploy approval');
  await expect(blockingSection.locator('[data-inbox-elapsed]').first()).toContainText(/^\d+[smh]/);

  // Local unread item appears in "done" section and can be cleared via "Mark all read" without clearing blocking item.
  const doneSection = popover.locator('[data-inbox-section="done"]');
  await expect(doneSection).toBeVisible();
  // Dock badge strictly retains only blocking + unread failure items (must NOT include completed-unread "done" s-bg).
  await expect.poll(async () => page.evaluate(() => {
    const snaps = (window as unknown as { __attentionSnapshots?: Array<{ sessions?: Array<{ sessionId: string; reason: string | null }> }> }).__attentionSnapshots ?? [];
    const last = snaps[snaps.length - 1];
    return (last?.sessions ?? []).filter((item) => item.reason != null).map((item) => item.sessionId);
  })).not.toContain('s-bg');
  await popover.locator('[data-inbox-mark-all]').click();
  await expect(popover.locator('[data-inbox-section="done"]')).toHaveCount(0);
  await expect(blockingSection).toBeVisible();

  // Click remote blocking item -> switches host to ssh-prod and selects acp-remote-1, and Dock badge tracks blocking reason!
  await blockingSection.locator('[data-inbox-item="acp-remote-1"] button').first().click();
  await expect(page.locator('[data-global-inbox]')).toHaveCount(0);
  await expect(page.locator('[data-session-id="acp-remote-1"]')).toHaveAttribute('aria-selected', 'true');
  await expect.poll(async () => page.evaluate(() => {
    const snaps = (window as unknown as { __attentionSnapshots?: Array<{ sessions?: Array<{ sessionId: string; reason: string | null }> }> }).__attentionSnapshots ?? [];
    const last = snaps[snaps.length - 1];
    return (last?.sessions ?? []).filter((item) => item.reason != null).map((item) => item.sessionId);
  })).toEqual(['acp-remote-1']);
});

test('R4 & R5: Companion Terminal drawer is isolated from rail and fills ACP draft without auto-sending; OpenInIdeMenu falls back on error; Changes (N) & Outline stay separated at 1360px and 720px', async ({ page }) => {
  const snap = snapshot({
    id: 'acp-1',
    directory: 'C:/repos/demo',
    info: { title: 'Header upgrade' },
    timeline: [
      userMessage('u1', 'Update the dashboard header'),
      toolItem('t1', {
        title: 'Edit src/App.tsx',
        content: [{ type: 'diff', path: 'src/App.tsx', oldText: 'old', newText: 'new' }],
      }),
      agentMessage('a1', 'Updated src/App.tsx.'),
    ],
  });

  await installAcpMock(page, {
    conversations: [snap],
    worktreeChanges: {
      available: true,
      branch: 'feat/header',
      files: [
        { path: 'src/App.tsx', status: 'modified', unstaged: true, additions: 3, deletions: 1 },
        { path: 'src/style.css', status: 'modified', unstaged: true, additions: 2, deletions: 0 },
      ],
      truncated: false,
    },
  });
  await page.addInitScript(() => {
    const origInvoke = (window as unknown as { __TAURI_INTERNALS__: { invoke: (cmd: string, args?: Record<string, unknown>) => Promise<unknown> } }).__TAURI_INTERNALS__.invoke;
    (window as unknown as { __TAURI_INTERNALS__: { invoke: (cmd: string, args?: Record<string, unknown>) => Promise<unknown> } }).__TAURI_INTERNALS__.invoke = async (cmd, args) => {
      if (cmd === 'replay_workbench_session') {
        return btoa('\x1b]133;C\x07npm test\r\nFAIL src/app.test.ts: expected 2 to equal 1\r\n\x1b]133;D;1\x07');
      }
      if (cmd === 'open_session_in_ide' && (window as unknown as { __failIde?: boolean }).__failIde) {
        throw new Error('VS Code binary not found');
      }
      return origInvoke(cmd, args);
    };
  });

  await openAcpWorkbench(page);

  // R3 & R5: Minimalist stage header retains icon-only Changes (count=2, no text label), Focus, and More while removing secondary buttons.
  const changesBtn = page.locator('[data-stage-changes]');
  await expect(changesBtn).toBeVisible();
  await expect(changesBtn).toHaveAttribute('data-stage-changes-count', '2');
  await expect(changesBtn).toHaveAttribute('aria-label', /2/);
  await expect(changesBtn).toHaveAttribute('title', /2/);
  await expect(changesBtn).not.toContainText('变更');
  await expect(page.locator('[data-stage-outline]')).toHaveCount(0);
  await expect(page.locator('[data-tool="companion-terminal"]')).toHaveCount(0);
  await expect(page.locator('[data-open-ide-primary]')).toHaveCount(0);
  await expect(page.locator('[data-stage-twiglane]')).toHaveCount(0);
  await expect(page.locator('[data-tool="split"]')).toHaveCount(0);
  await expect(page.locator('[data-tool="mobile-handoff"]')).toHaveCount(0);

  // Check zero horizontal overflow at both 1360px and 720px!
  for (const width of [1360, 720]) {
    await page.setViewportSize({ width, height: 800 });
    await expect(changesBtn).toBeVisible();
    const overflow = await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
    expect(overflow).toBeLessThanOrEqual(0);
  }
  await page.setViewportSize({ width: 1360, height: 800 });
  await expect(page.locator('[data-session-id="acp-1"]')).toBeVisible();

  // R6 & R13: Outline is owned by AcpInspector & Mod+Shift+E (not duplicated in Stage More menu).
  await page.keyboard.press('Control+Shift+E');
  await expect(page.locator('[data-acp-inspector]')).toBeVisible();
  await page.keyboard.press('Control+Shift+E');
  await expect(page.locator('[data-acp-inspector]')).toHaveCount(0);

  // R13: Open Companion Terminal drawer directly from Stage More level 1 -> stays strictly excluded from main SessionRail.
  const railCountBefore = await page.locator('[role="tablist"][aria-label="会话列表"] [role="tab"]').count();
  expect(railCountBefore).toBe(1);
  const companionMenu = await openStageMoreMenu(page);
  await companionMenu.locator('[data-stage-menu-companion]').click();
  const drawer = page.locator('[data-companion-drawer]');
  await expect(drawer).toBeVisible();
  await expect(drawer.locator('[data-companion-tab]')).toHaveCount(1);
  expect(await page.locator('[role="tablist"][aria-label="会话列表"] [role="tab"]').count()).toBe(railCountBefore);

  // Wait for OSC 133 replay in companion terminal, then send failure slice to ACP draft (must NOT auto-send!).
  await expect(drawer.locator('.xterm-accessibility-tree')).toContainText('FAIL src/app.test.ts');
  await drawer.locator('[data-companion-send="failure"]').click();
  const composerInput = page.getByRole('combobox', { name: /给 Codex 的消息/ });
  await expect(composerInput).toHaveValue(/FAIL src\/app\.test\.ts/);
  const sentPrompts = await page.evaluate(() => (window as unknown as { __acpTest: { prompts: unknown[] } }).__acpTest.prompts.length);
  expect(sentPrompts).toBe(0);

  // Close companion drawer.
  await drawer.locator('[data-companion-close]').click();
  await expect(drawer).toHaveCount(0);

  // R13: Stage More level 1 -> Open in IDE opens the portaled IDE picker popover;
  // launching VS Code works and failure shows folder/terminal fallback buttons.
  const ideMenu1 = await openStageMoreMenu(page);
  await ideMenu1.locator('[data-stage-menu-ide]').click();
  const idePopover = page.locator('[data-open-ide-popover]');
  await expect(idePopover).toBeVisible();
  await idePopover.locator('[data-ide-id="vscode"]').click();
  await expect.poll(async () => page.evaluate(() => (window as unknown as { __acpTest: { ideOpens: unknown[] } }).__acpTest.ideOpens.length)).toBe(1);

  await page.evaluate(() => { (window as unknown as { __failIde?: boolean }).__failIde = true; });
  const ideMenu2 = await openStageMoreMenu(page);
  await ideMenu2.locator('[data-stage-menu-ide]').click();
  await expect(idePopover).toBeVisible();
  await idePopover.locator('[data-ide-id="vscode"]').click();
  const ideError = page.locator('[data-open-ide-error]');
  await expect(ideError).toBeVisible();
  await expect(ideError).toContainText('VS Code binary not found');
  await ideError.locator('[data-open-ide-fallback="terminal"]').click();
  await expect(page.locator('[data-companion-drawer]')).toBeVisible();
});

test('R6 & R7: Twiglane verified delivery banner triggers clean Worktree close, and dirty/occupied Worktree enforces 4-way safe teardown without silent discard', async ({ page }) => {
  const HEAD_OLD = '1111111111111111111111111111111111111111';
  const HEAD_NEW = '2222222222222222222222222222222222222222';
  await page.addInitScript(({ headOld, headNew }) => {
    Object.assign(window, {
      __ledger: [
        { mainCheckout: 'C:/repos/app', worktreePath: 'C:/repos/.worktrees/app-clean', branch: 'feat/clean', environment: 'prepared' },
        { mainCheckout: 'C:/repos/app', worktreePath: 'C:/repos/.worktrees/app-dirty', branch: 'feat/dirty', environment: 'prepared' },
      ],
      __moreSessions: [
        { id: 's-dirty', toolId: 'claude_code', projectId: null, directory: 'C:/repos/.worktrees/app-dirty', mode: 'normal', running: true, exitCode: null, startedAt: Date.now() - 5000 },
      ],
      __worktreeInspections: {
        'C:/repos/.worktrees/app-clean': {
          managed: true,
          worktreePath: 'C:/repos/.worktrees/app-clean',
          mainCheckout: 'C:/repos/app',
          branch: 'feat/clean',
          missing: false,
          otherRunningSessions: [],
          dirtyFiles: [],
          unmergedCommits: [],
          cleanAndMerged: true,
          detail: null,
        },
        'C:/repos/.worktrees/app-dirty': {
          managed: true,
          worktreePath: 'C:/repos/.worktrees/app-dirty',
          mainCheckout: 'C:/repos/app',
          branch: 'feat/dirty',
          missing: false,
          otherRunningSessions: [],
          dirtyFiles: ['src/dirty.ts'],
          unmergedCommits: ['abc1234 WIP refactor'],
          cleanAndMerged: false,
          detail: null,
        },
      },
      __testReviewState: {
        reviewId: 'rev-clean-1',
        sessionId: 's1',
        worktreePath: 'C:/repos/.worktrees/app-clean',
        protocolVersion: 3,
        resultRevision: 1,
        workspaceId: null,
        repositoryId: null,
        workspaceName: null,
        baseline: headOld,
        status: 'returned',
        reason: null,
        outcome: 'committed',
        headOid: headNew,
        worktreeState: 'clean',
        meta: {},
        createdAt: Date.now() - 2000,
      },
      __testCodeStatus: {
        sessionId: 's1',
        worktreePath: 'C:/repos/.worktrees/app-clean',
        branch: 'feat/clean',
        headOid: headNew,
        uncommittedFiles: 0,
        state: 'ready',
        reason: null,
      },
    });
  }, { headOld: HEAD_OLD, headNew: HEAD_NEW });

  await installWorkbenchMock(page);
  await page.addInitScript(() => {
    const origInvoke = (window as unknown as { __TAURI_INTERNALS__: { invoke: (cmd: string, args?: Record<string, unknown>) => Promise<unknown> } }).__TAURI_INTERNALS__.invoke;
    (window as unknown as { __TAURI_INTERNALS__: { invoke: (cmd: string, args?: Record<string, unknown>) => Promise<unknown> } }).__TAURI_INTERNALS__.invoke = async (cmd, args) => {
      if (cmd === 'list_workbench_sessions') {
        const rows = await origInvoke(cmd, args) as Array<{ id: string; directory: string }>;
        return rows.map((row) => row.id === 's1' ? { ...row, directory: 'C:/repos/.worktrees/app-clean' } : row);
      }
      if (cmd === 'twiglane_review_state' && args?.sessionId === 's1') {
        return (window as unknown as { __testReviewState?: unknown }).__testReviewState ?? null;
      }
      if (cmd === 'workbench_code_status' && args?.sessionId === 's1') {
        return (window as unknown as { __testCodeStatus?: unknown }).__testCodeStatus ?? null;
      }
      return origInvoke(cmd, args);
    };
  });

  await page.goto('/');
  await page.getByRole('navigation', { name: '页面' }).getByRole('button', { name: '工作台', exact: true }).click();
  await expect(page.locator('[data-session-id="s1"]')).toBeVisible();

  // R6: Verified Twiglane committed delivery banner appears with HEAD OID & one-click "Close thread & clean Worktree".
  const banner = page.locator('[data-twiglane-delivery-banner]');
  await expect(banner).toBeVisible();
  await expect(banner).toHaveAttribute('data-tone', 'verified');
  await expect(banner).toContainText('2222222');
  await banner.locator('[data-delivery-close-clean]').click();

  // R7 Clean path: WorktreeCloseDialog shows clean state and closes + cleans with confirm=false.
  const closeDialog = page.locator('[data-worktree-close-dialog]');
  await expect(closeDialog).toBeVisible();
  await expect(closeDialog).toHaveAttribute('data-state', 'clean');
  await closeDialog.locator('[data-worktree-close-and-clean]').click();
  await expect(closeDialog).toHaveCount(0);
  await expect.poll(async () => page.evaluate(() => (window as unknown as { __cleanups?: Array<{ path: string; confirm: boolean }> }).__cleanups ?? [])).toEqual([
    { path: 'C:/repos/.worktrees/app-clean', confirm: false },
  ]);

  // R7 Dirty/unmerged path: attempting to close s-dirty triggers 4-way safe teardown and blocks silent discard.
  const dirtyRow = page.locator('[data-session-id="s-dirty"]');
  await expect(dirtyRow).toBeVisible();
  await dirtyRow.click({ button: 'middle' });

  await expect(closeDialog).toBeVisible();
  await expect(closeDialog).toHaveAttribute('data-state', 'dirty');
  await expect(closeDialog.locator('[data-worktree-dirty-list]')).toContainText('src/dirty.ts');
  await expect(closeDialog.locator('[data-worktree-unmerged-list]')).toContainText('abc1234 WIP refactor');
  // All 4 safe routes exist, and force discard is disabled until explicit checkbox confirmation!
  await expect(closeDialog.locator('[data-worktree-route="twiglane"]')).toBeVisible();
  await expect(closeDialog.locator('[data-worktree-route="terminal"]')).toBeVisible();
  await expect(closeDialog.locator('[data-worktree-route="ide"]')).toBeVisible();
  await expect(closeDialog.locator('[data-worktree-close-only]')).toBeVisible();
  const forceBtn = closeDialog.locator('[data-worktree-force-clean]');
  await expect(forceBtn).toBeDisabled();

  // Confirming secondary checkbox enables force discard and invokes cleanup_worktree(confirm: true).
  await closeDialog.locator('[data-worktree-force-check]').check();
  await expect(forceBtn).toBeEnabled();
  await forceBtn.click();
  await expect(closeDialog).toHaveCount(0);
  await expect.poll(async () => page.evaluate(() => (window as unknown as { __cleanups?: Array<{ path: string; confirm: boolean }> }).__cleanups ?? [])).toEqual([
    { path: 'C:/repos/.worktrees/app-clean', confirm: false },
    { path: 'C:/repos/.worktrees/app-dirty', confirm: true },
  ]);
});

test('mixed inbox requests count sessions separately, filter by kind, and locate only live IDs', async ({ page }) => {
  const request = (id: string, question = false) => toolItem(id, {
    title: id, status: 'pending',
    permission: { requestId: id, userQuestion: question, subject: id,
      options: [{ optionId: 'once', name: '允许一次', kind: 'allow_once' }] },
  });
  await installAcpMock(page, { conversations: [
    snapshot({ id: 'mixed', state: 'waiting_permission', pending: ['first', 'second', 'ask'],
      timeline: [request('first'), request('second'), request('ask', true)] }),
    snapshot({ id: 'login', state: 'auth_required' }),
  ] });
  await openAcpWorkbench(page);
  await expect(page.locator('[role="tab"][data-session-id="mixed"]')).toBeVisible();
  await expect(page.locator('[role="tab"][data-session-id="login"]')).toBeVisible();
  const trigger = page.locator('[data-inbox-trigger]').first();
  await trigger.click();
  const inbox = page.locator('[data-global-inbox]');
  await expect(inbox.locator('[data-inbox-counts]')).toContainText('2 个待办会话');
  await expect(inbox.locator('[data-inbox-counts]')).toContainText('4 项请求');
  await expect(inbox.locator('[data-inbox-counts]')).toContainText('0 条未读通知');
  await expect(inbox.locator('[data-inbox-item="mixed"]')).toHaveCount(3);
  await inbox.locator('[data-inbox-request="second"] button').click();
  await expect(page.locator('[data-active-request-id="second"]')).toBeVisible();
  await trigger.click();
  await page.evaluate(timeline => (window as any).__acpSessionState('mixed', {
    seq: 2, pending: ['first', 'other', 'ask'], timeline,
  }), [request('first'), request('other'), request('ask', true)]);
  await expect(inbox.locator('[data-inbox-request="second"]')).toHaveCount(0);
  await expect(inbox.locator('[data-inbox-request="other"]')).toBeVisible();
  await inbox.locator('[data-inbox-request="ask"] button').click();
  await expect(page.locator('[data-active-request-id="ask"]')).toBeVisible();
  // Another device settles the selected approval before the queued jump runs.
  await trigger.click();
  await inbox.locator('[data-inbox-request="other"] button').evaluate(button => {
    (button as HTMLButtonElement).click();
    (window as any).__acpSessionState('mixed', { seq: 3, pending: ['first', 'ask'] });
  });
  await expect(page.locator('[data-workbench-notice]')).toContainText('目标请求已处理或失效');
  await expect(page.locator('[data-active-request-id="ask"]')).toBeVisible();
  expect(await page.evaluate(() => (window as any).__acpTest.answers)).toEqual([]);
});

test('Regression: Cross-host Global Inbox jump selects exact session on multi-session host, works with 0 sessions on active host, and renders only one portal in narrow drawer', async ({ page }) => {
  const localSnapA = snapshot({
    id: 'acp-local-a',
    toolId: 'codex',
    directory: 'C:/repos/alpha',
    info: { title: 'Local Alpha First' },
    timeline: [userMessage('u-a', 'First local thread'), agentMessage('a-a', 'Idle.')],
  });
  const localSnapB = snapshot({
    id: 'acp-local-b',
    toolId: 'codex',
    directory: 'C:/repos/beta',
    state: 'waiting_permission',
    pending: ['perm-local-b'],
    info: { title: 'Local Beta Blocking' },
    timeline: [
      userMessage('u-b', 'Needs approval on beta'),
      toolItem('tool-b', {
        title: 'Run migration',
        status: 'pending',
        permission: {
          requestId: 'perm-local-b',
          options: [{ optionId: 'allow', name: 'Allow', kind: 'allow_once' }],
        },
      }),
    ],
  });

  await installAcpMock(page, {
    conversations: [localSnapA, localSnapB],
    remoteHost: true,
  });
  await page.addInitScript(() => {
    const origInvoke = (window as unknown as { __TAURI_INTERNALS__: { invoke: (cmd: string, args?: Record<string, unknown>) => Promise<unknown> } }).__TAURI_INTERNALS__.invoke;
    (window as unknown as { __TAURI_INTERNALS__: { invoke: (cmd: string, args?: Record<string, unknown>) => Promise<unknown> } }).__TAURI_INTERNALS__.invoke = async (cmd, args) => {
      if (cmd === 'resolve_git_roots') {
        return {
          'C:/repos/beta': { mainCheckout: 'C:/repos/beta', repository: 'beta', branch: 'fix/beta-migration', isWorktree: false },
        };
      }
      return origInvoke(cmd, args);
    };
  });

  await openAcpWorkbench(page);
  // acpMock with remoteHost: true opens on the SSH host; switch to Local first so acp-local-a is remembered as local's active session.
  const hostSwitcher = page.getByRole('button', { name: /运行位置/ }).first();
  await hostSwitcher.click();
  await page.getByRole('menuitemradio', { name: /本机/ }).first().click();
  await page.locator('[data-session-id="acp-local-a"]').click();
  await expect(page.locator('[data-session-id="acp-local-a"]')).toHaveAttribute('aria-selected', 'true');

  // Switch back to the SSH host which has 0 sessions -> Global Inbox trigger & shortcut must STILL work!
  await page.getByRole('button', { name: /运行位置/ }).first().click();
  await page.getByRole('menuitemradio', { name: /SSH fixture/i }).first().click();
  await expect(page.locator('[data-workbench-launcher]')).toBeVisible();

  // Trigger button is visible on the 0-session launcher chrome, and Mod+Shift+I opens the single Inbox panel.
  const triggerAtZero = page.locator('[data-inbox-trigger]').first();
  await expect(triggerAtZero).toBeVisible();
  await page.keyboard.press('Control+Shift+I');
  const inbox = page.locator('[data-global-inbox]');
  await expect(inbox).toHaveCount(1);
  await expect(inbox).toBeVisible();
  const betaRow = inbox.locator('[data-inbox-item="acp-local-b"]');
  await expect(betaRow).toBeVisible();
  await expect(betaRow.locator('[data-inbox-branch]')).toContainText('fix/beta-migration');
  await expect(betaRow.locator('[data-inbox-elapsed]')).toContainText(/^\d+[smh]/);

  // Jump from 0-session SSH host to acp-local-b (NOT the previously selected acp-local-a!).
  await betaRow.locator('button').first().click();
  await expect(inbox).toHaveCount(0);
  await expect(page.locator('[data-session-id="acp-local-b"]')).toHaveAttribute('aria-selected', 'true');
  await expect(page.locator('[data-session-id="acp-local-a"]')).toHaveAttribute('aria-selected', 'false');

  // Minimize the ask/approval dock on the ALREADY-ACTIVE session, then click its blocking Inbox item again -> must still call locatePendingOrAsk() and re-expand the dock!
  const betaPane = page.locator('[data-pane-session="acp-local-b"]');
  const askDock = betaPane.locator('[data-acp-ask-dock]');
  await expect(askDock).toHaveAttribute('data-acp-ask-dock', 'expanded');
  await askDock.locator('[data-acp-ask-minimize]').click();
  await expect(askDock).toHaveAttribute('data-acp-ask-dock', 'minimized');
  await page.keyboard.press('Control+Shift+I');
  await expect(inbox).toBeVisible();
  await inbox.locator('[data-inbox-item="acp-local-b"] button').first().click();
  await expect(inbox).toHaveCount(0);
  await expect(askDock).toHaveAttribute('data-acp-ask-dock', 'expanded');

  // Narrow 720px viewport with undocked rail drawer open alongside stage header: opening Inbox mounts ONLY 1 portal!
  await page.setViewportSize({ width: 720, height: 800 });
  await page.locator('[data-narrow-session-trigger]').click();
  await expect(page.locator('[data-narrow-session-popover]')).toBeVisible();
  await page.locator('[data-narrow-session-popover] [data-inbox-trigger]').click();
  await expect(page.locator('[data-global-inbox]')).toHaveCount(1);
});

test('Regression: Stage Twiglane launch failure shows inline Companion Terminal / Open in IDE fallback with zero pageerror', async ({ page }) => {
  const pageErrors: string[] = [];
  page.on('pageerror', (err) => pageErrors.push(err.message));

  const snap = snapshot({
    id: 'acp-tw-fail',
    directory: 'C:/repos/demo',
    info: { title: 'Twiglane fallback test' },
    timeline: [userMessage('u1', 'Check changes'), agentMessage('a1', 'Done.')],
  });
  await installAcpMock(page, { conversations: [snap] });
  await page.addInitScript(() => {
    const origInvoke = (window as unknown as { __TAURI_INTERNALS__: { invoke: (cmd: string, args?: Record<string, unknown>) => Promise<unknown> } }).__TAURI_INTERNALS__.invoke;
    (window as unknown as { __TAURI_INTERNALS__: { invoke: (cmd: string, args?: Record<string, unknown>) => Promise<unknown> } }).__TAURI_INTERNALS__.invoke = async (cmd, args) => {
      if (cmd === 'twiglane_start_review') {
        throw { code: 'twiglane_not_installed', message: 'Twiglane not installed' };
      }
      return origInvoke(cmd, args);
    };
  });

  await openAcpWorkbench(page);
  await expect(page.locator('[data-acp-body="acp-tw-fail"]')).toBeVisible();
  // R13: Twiglane review is triggered from Cmd+K (or directory/branch capsule / AcpInspector), no longer duplicated in Stage More menu.
  await page.keyboard.press('Control+k');
  const palette = page.locator('[data-command-palette]');
  await expect(palette).toBeVisible();
  await palette.getByRole('combobox').fill('Twiglane');
  await palette.locator('[data-command-id="action:twiglane-review"]').click();

  const fallback = page.locator('[data-stage-twiglane-fallback]');
  await expect(fallback).toBeVisible();
  await expect(fallback.locator('[data-stage-twiglane-fallback-terminal]')).toBeVisible();
  await expect(fallback.locator('[data-stage-twiglane-fallback-ide]')).toBeVisible();
  expect(pageErrors).toEqual([]);

  // Clicking Companion Terminal fallback opens the drawer cleanly.
  await fallback.locator('[data-stage-twiglane-fallback-terminal]').click();
  await expect(page.locator('[data-companion-drawer]')).toBeVisible();
  expect(pageErrors).toEqual([]);
});

test('Regression: Idle WorktreeCloseDialog Open-in-IDE targets worktree directory, needsConfirmation transitions to dirty 4-way flow, and clearEndedSessions inspects managed worktrees', async ({ page }) => {
  await page.addInitScript(() => {
    Object.assign(window, {
      __ledger: [
        { mainCheckout: 'C:/repos/app', worktreePath: 'C:/repos/.worktrees/app-idle', branch: 'feat/idle', environment: 'prepared' },
        { mainCheckout: 'C:/repos/app', worktreePath: 'C:/repos/.worktrees/app-ended', branch: 'feat/ended', environment: 'prepared' },
      ],
      __moreSessions: [
        { id: 's-ended', toolId: 'claude_code', projectId: null, directory: 'C:/repos/.worktrees/app-ended', mode: 'normal', running: false, exitCode: 0, startedAt: Date.now() - 8000 },
      ],
      __worktreeInspections: {
        'C:/repos/.worktrees/app-idle': {
          managed: true,
          worktreePath: 'C:/repos/.worktrees/app-idle',
          mainCheckout: 'C:/repos/app',
          branch: 'feat/idle',
          missing: false,
          otherRunningSessions: [],
          dirtyFiles: [],
          unmergedCommits: [],
          cleanAndMerged: true,
          detail: null,
        },
        'C:/repos/.worktrees/app-ended': {
          managed: true,
          worktreePath: 'C:/repos/.worktrees/app-ended',
          mainCheckout: 'C:/repos/app',
          branch: 'feat/ended',
          missing: false,
          otherRunningSessions: [],
          dirtyFiles: ['src/uncommitted.ts'],
          unmergedCommits: [],
          cleanAndMerged: false,
          detail: null,
        },
      },
    });
  });

  await installWorkbenchMock(page);
  await page.addInitScript(() => {
    const ideCalls: Array<{ sessionId: string; ideId: string; directory?: string | null }> = [];
    Object.assign(window, { __ideCalls: ideCalls, __cleanupCalls: 0 });
    const origInvoke = (window as unknown as { __TAURI_INTERNALS__: { invoke: (cmd: string, args?: Record<string, unknown>) => Promise<unknown> } }).__TAURI_INTERNALS__.invoke;
    (window as unknown as { __TAURI_INTERNALS__: { invoke: (cmd: string, args?: Record<string, unknown>) => Promise<unknown> } }).__TAURI_INTERNALS__.invoke = async (cmd, args) => {
      if (cmd === 'cleanup_worktree' && args?.path === 'C:/repos/.worktrees/app-idle' && !args?.confirm) {
        return { removed: false, needsConfirmation: true, detail: 'Dirty files appeared before removal' };
      }
      if (cmd === 'open_session_in_ide') {
        ideCalls.push({ sessionId: String(args?.sessionId ?? ''), ideId: String(args?.ideId ?? ''), directory: (args?.directory as string | null | undefined) ?? null });
        if ((window as unknown as { __failIdeOnce?: boolean }).__failIdeOnce) {
          (window as unknown as { __failIdeOnce?: boolean }).__failIdeOnce = false;
          throw new Error('IDE binary missing');
        }
        return null;
      }
      return origInvoke(cmd, args);
    };
  });

  await page.goto('/');
  // The app starts on the workbench. A click on its entry here could land after the terminal took the focus, and take it away.
  await expect(page.locator('[data-session-id="s1"]')).toBeVisible();

  // 1. Open Manage Worktrees via Cmd+K (Ctrl+Shift+K while terminal is focused, R13), switch scope to All projects, and click Clean on idle worktree app-idle -> cleanup returns needsConfirmation and opens dirty WorktreeCloseDialog!
  // The shortcut belongs to the terminal, which takes the focus in a frame after its session is shown.
  await expect(page.locator('.xterm-helper-textarea').first()).toBeFocused();
  await page.keyboard.press('Control+Shift+k');
  const wtPalette = page.locator('[data-command-palette]');
  await expect(wtPalette).toBeVisible();
  await wtPalette.getByRole('combobox').fill('管理工作树');
  await wtPalette.locator('[data-command-id="action:worktree-setup"]').click();
  await page.getByRole('radio', { name: /全部项目/ }).click();
  await page.getByRole('button', { name: /清理 feat\/idle/i }).click();

  const closeDialog = page.locator('[data-worktree-close-dialog]');
  await expect(closeDialog).toBeVisible();
  await expect(closeDialog).toHaveAttribute('data-state', 'dirty');
  await expect(closeDialog).toContainText('Dirty files appeared before removal');
  await expect(closeDialog.locator('[data-worktree-force-clean]')).toBeVisible();

  // First IDE open fails -> dialog stays open and surfaces the error.
  await page.evaluate(() => { (window as unknown as { __failIdeOnce?: boolean }).__failIdeOnce = true; });
  await closeDialog.locator('[data-worktree-route="ide"]').click();
  await expect(closeDialog).toBeVisible();
  await expect(closeDialog).toContainText('IDE binary missing');

  // Second IDE open succeeds -> passes sessionId='' and exact worktree directory (NOT selectedId 's1'!).
  await closeDialog.locator('[data-worktree-route="ide"]').click();
  await expect(closeDialog).toHaveCount(0);
  const ideCalls = await page.evaluate(() => (window as unknown as { __ideCalls?: Array<{ sessionId: string; directory: string | null }> }).__ideCalls ?? []);
  expect(ideCalls.at(-1)).toMatchObject({ sessionId: '', directory: 'C:/repos/.worktrees/app-idle' });

  // 2. Clear ended sessions must inspect s-ended's managed worktree instead of silently closing it!
  await page.getByRole('button', { name: '清理已结束' }).click();
  await expect(closeDialog).toBeVisible();
  await expect(closeDialog).toHaveAttribute('data-state', 'dirty');
  await expect(closeDialog.locator('[data-worktree-dirty-list]')).toContainText('src/uncommitted.ts');
  await expect(page.locator('[data-session-id="s-ended"]')).toBeVisible();
});

test('Regression: CompanionTerminalDrawer keeps previous owner companion PTY isolated when switching sessions', async ({ page }) => {
  const snapA = snapshot({ id: 'acp-a', directory: 'C:/repos/a', info: { title: 'Session A' }, timeline: [userMessage('u1', 'A')] });
  const snapB = snapshot({ id: 'acp-b', directory: 'C:/repos/b', info: { title: 'Session B' }, timeline: [userMessage('u2', 'B')] });
  await installAcpMock(page, { conversations: [snapA, snapB] });
  await openAcpWorkbench(page);

  // Open Companion Terminal on Session A via Stage More level 1 -> creates companion-1.
  await page.locator('[data-session-id="acp-a"]').click();
  const compMenu = await openStageMoreMenu(page);
  await compMenu.locator('[data-stage-menu-companion]').click();
  const drawer = page.locator('[data-companion-drawer]');
  await expect(drawer).toBeVisible();
  const tabA = drawer.locator('[data-companion-tab]').first();
  await expect(tabA).toBeVisible();
  const compAId = await tabA.getAttribute('data-companion-tab');
  expect(compAId).toBeTruthy();

  // Switch to Session B while drawer remains open -> creates companion-2 for Session B without showing Session A's tab.
  await page.locator('[data-session-id="acp-b"]').click();
  await expect(drawer).toHaveAttribute('data-owner-session', 'acp-b');
  await expect(drawer.locator(`[data-companion-tab="${compAId}"]`)).toHaveCount(0);
  await expect(drawer.locator('[data-companion-tab]')).toHaveCount(1);

  // Emit output & exit for Session A's still-running companion PTY while viewing Session B -> must stay isolated from main rail!
  await page.evaluate((id) => {
    const w = window as unknown as { __acpTest?: { emit?: (event: string, payload: unknown) => void } };
    w.__acpTest?.emit?.('cliora:session-output', { sessionId: id, dataBase64: btoa('leaked companion output\r\n') });
    w.__acpTest?.emit?.('cliora:session-exit', { sessionId: id, exitCode: 1 });
  }, compAId);

  // Main rail still has ONLY acp-a and acp-b (no leaked companion row or error state on main sessions).
  await expect(page.locator('[role="tablist"][aria-label="会话列表"] [role="tab"]')).toHaveCount(2);
  await expect(page.locator(`[data-session-id="${compAId}"]`)).toHaveCount(0);
});

test('Regression: Split-view secondary pane context menu Open in IDE keeps popover open and targets that pane', async ({ page }) => {
  const snapA = snapshot({
    id: 'acp-split-a',
    directory: 'C:/repos/alpha',
    info: { title: 'Split Alpha' },
    timeline: [userMessage('u1', 'Alpha task'), agentMessage('a1', 'Alpha reply.')],
  });
  const snapB = snapshot({
    id: 'acp-split-b',
    directory: 'C:/repos/beta',
    info: { title: 'Split Beta' },
    timeline: [userMessage('u2', 'Beta task'), agentMessage('a2', 'Beta reply.')],
  });
  await installAcpMock(page, { conversations: [snapA, snapB] });
  await openAcpWorkbench(page);

  // Select Alpha and open split view so Beta is the non-selected secondary pane.
  await page.locator('[data-session-id="acp-split-a"]').click();
  await page.keyboard.press('Control+Shift+D');
  const secondaryPane = page.locator('[data-pane-session="acp-split-b"]');
  await expect(secondaryPane).toBeVisible();
  await expect(page.locator('[data-session-id="acp-split-a"]')).toHaveAttribute('aria-selected', 'true');

  // Right-click the secondary pane -> Session actions... -> Open in IDE (level 1, R13).
  await secondaryPane.getByText('Beta reply.').click({ button: 'right' });
  const convMenu = page.locator('[data-workbench-menu="root"]');
  await expect(convMenu).toBeVisible();
  await convMenu.getByRole('menuitem', { name: '会话操作…' }).click();
  await page.locator('[data-workbench-menu="root"] [data-stage-menu-ide]').click();

  // Popover must stay open (not immediately closed by selectedId change) and launch Beta's directory.
  const idePopover = page.locator('[data-open-ide-popover]');
  await expect(idePopover).toBeVisible();
  await expect(page.locator('[data-session-id="acp-split-b"]')).toHaveAttribute('aria-selected', 'true');
  await idePopover.locator('[data-ide-id="vscode"]').click();
  await expect.poll(async () => page.evaluate(() => (window as unknown as { __acpTest: { ideOpens: Array<[string, string, string]> } }).__acpTest.ideOpens)).toEqual([
    ['acp-split-b', 'vscode', 'C:/repos/beta'],
  ]);
});

test('R7: Global Inbox hides trigger at 0 items across rail/collapsed/focus/launcher, stays reachable via Mod+Shift+I & Stage More submenu, and dynamically shows/hides cleanly even while open', async ({ page }) => {
  const pageErrors: string[] = [];
  page.on('pageerror', (err) => pageErrors.push(err.message));

  await page.addInitScript(() => {
    Object.assign(window, {
      __moreSessions: [
        { id: 's-bg', toolId: 'claude_code', projectId: null, directory: 'C:/work/bg', mode: 'normal', running: true, exitCode: null, startedAt: Date.now() - 20_000 },
      ],
    });
  });

  await installWorkbenchMock(page);
  await page.addInitScript(() => {
    const origInvoke = (window as unknown as { __TAURI_INTERNALS__: { invoke: (cmd: string, args?: Record<string, unknown>) => Promise<unknown> } }).__TAURI_INTERNALS__.invoke;
    (window as unknown as { __TAURI_INTERNALS__: { invoke: (cmd: string, args?: Record<string, unknown>) => Promise<unknown> } }).__TAURI_INTERNALS__.invoke = async (cmd, args) => {
      if (cmd === 'replay_workbench_session') {
        const replayed = ((window as unknown as { __replayedIds?: string[] }).__replayedIds ??= []);
        if (typeof args?.sessionId === 'string' && !replayed.includes(args.sessionId)) replayed.push(args.sessionId);
      }
      return origInvoke(cmd, args);
    };
  });

  await page.goto('/');
  await page.getByRole('navigation', { name: '页面' }).getByRole('button', { name: '工作台', exact: true }).click();
  await expect(page.locator('[data-session-id="s1"]')).toBeVisible();
  await expect.poll(async () => page.evaluate(() => (window as unknown as { __replayedIds?: string[] }).__replayedIds ?? [])).toContain('s-bg');

  // 0 items -> no [data-inbox-trigger] in expanded rail or collapsed slim rail.
  await expect(page.locator('[data-inbox-trigger]')).toHaveCount(0);
  await page.keyboard.press('Control+Shift+B');
  await expect(page.locator('[data-rail-slim="true"]')).toBeVisible();
  await expect(page.locator('[data-inbox-trigger]')).toHaveCount(0);
  await page.keyboard.press('Control+Shift+B');
  await expect(page.locator('[data-rail-slim="true"]')).toHaveCount(0);

  // 0 items -> no [data-inbox-trigger] in focus mode stage bar.
  await stageMenuAction(page, /^专注模式/);
  await expect(page.locator('[data-inbox-trigger]')).toHaveCount(0);
  await page.getByRole('button', { name: '退出专注模式' }).click();

  // 0 items -> no [data-inbox-trigger] in narrow viewport stage bar.
  await page.setViewportSize({ width: 720, height: 800 });
  await expect(page.locator('[data-inbox-trigger]')).toHaveCount(0);
  await page.setViewportSize({ width: 1360, height: 800 });

  // 0 items -> no [data-inbox-trigger] on launcher chrome bar.
  await page.getByRole('button', { name: '新建会话', exact: true }).click();
  const launcher = page.locator('[data-workbench-launcher]');
  await expect(launcher).toBeVisible();
  await expect(page.locator('[data-inbox-trigger]')).toHaveCount(0);
  await launcher.locator('[data-launcher-back]').click();
  await expect(launcher).toHaveCount(0);

  // 0 items -> Mod+Shift+I opens empty Global Inbox anchored stably at top-right of viewport.
  await page.keyboard.press('Control+Shift+I');
  const inbox = page.locator('[data-global-inbox]');
  await expect(inbox).toBeVisible();
  await expect(inbox.locator('[data-inbox-empty]')).toBeVisible();
  const rectByShortcut = await inbox.boundingBox();
  expect(rectByShortcut).not.toBeNull();
  expect(rectByShortcut!.x + rectByShortcut!.width).toBeGreaterThan(1360 - 40);
  expect(rectByShortcut!.y).toBeLessThanOrEqual(80);
  await page.keyboard.press('Escape');
  await expect(inbox).toHaveCount(0);

  // 0 items -> Global Inbox is NOT duplicated in Stage More menu (R5, R13), and remains reachable via Cmd+K.
  const stageRoot = await openStageMoreMenu(page);
  await expect(stageRoot.locator('[data-stage-menu-inbox]')).toHaveCount(0);
  await stageRoot.locator('[data-workbench-menu-more]').click();
  await expect(page.locator('[data-workbench-menu="submenu"] [data-stage-menu-inbox]')).toHaveCount(0);
  await page.keyboard.press('Escape');
  await page.keyboard.press('Escape');

  await page.keyboard.press('Control+k');
  const palette = page.locator('[data-command-palette]');
  await expect(palette).toBeVisible();
  await palette.getByRole('combobox').fill('待办');
  await palette.locator('[data-command-id="action:inbox"]').click();
  await expect(inbox).toBeVisible();
  await expect(inbox.locator('[data-inbox-empty]')).toBeVisible();
  const rectByPalette = await inbox.boundingBox();
  expect(rectByPalette).not.toBeNull();
  expect(rectByPalette!.x + rectByPalette!.width).toBeGreaterThan(1360 - 40);
  await page.keyboard.press('Escape');
  await expect(inbox).toHaveCount(0);

  // Background session finishes -> inbox count becomes 1 -> trigger immediately appears with badge!
  await page.evaluate(() => {
    const w = window as unknown as { __output: (text: string, sessionId?: string) => void };
    w.__output('background finished\r\n', 's-bg');
  });
  const trigger = page.locator('[data-inbox-trigger]').first();
  await expect(trigger).toBeVisible();
  await expect(trigger.locator('[data-inbox-count="1"]')).toBeVisible();

  // Open panel via trigger, then mark all read while panel stays open -> trigger unmounts, panel falls back stably without error!
  await trigger.click();
  await expect(inbox).toBeVisible();
  await inbox.locator('[data-inbox-mark-all]').click();
  await expect(page.locator('[data-inbox-trigger]')).toHaveCount(0);
  await expect(inbox).toBeVisible();
  await expect(inbox.locator('[data-inbox-empty]')).toBeVisible();
  const rectAfterZero = await inbox.boundingBox();
  expect(rectAfterZero).not.toBeNull();
  expect(rectAfterZero!.x).toBeGreaterThanOrEqual(8);
  expect(rectAfterZero!.x + rectAfterZero!.width).toBeLessThanOrEqual(1360 - 4);
  expect(rectAfterZero!.y).toBeGreaterThanOrEqual(8);
  await page.keyboard.press('Escape');
  await expect(inbox).toHaveCount(0);
  expect(pageErrors).toEqual([]);
});

test('R13: Global Inbox mark-read suppresses background PTY repaint loops, excludes working state, supports failed mark-read, re-arms on OSC133/view/exit, and preserves blocking bell', async ({ page }) => {
  const pageErrors: string[] = [];
  page.on('pageerror', (err) => pageErrors.push(err.message));

  await page.addInitScript(() => {
    Object.assign(window, {
      __moreSessions: [
        { id: 's-bg', toolId: 'claude_code', projectId: null, directory: 'C:/work/bg', mode: 'normal', running: true, exitCode: null, startedAt: Date.now() - 25_000 },
        { id: 's-bell', toolId: 'codex', projectId: null, directory: 'C:/work/bell', mode: 'normal', running: true, exitCode: null, startedAt: Date.now() - 20_000 },
      ],
    });
  });

  await installWorkbenchMock(page);
  await page.addInitScript(() => {
    const origInvoke = (window as unknown as { __TAURI_INTERNALS__: { invoke: (cmd: string, args?: Record<string, unknown>) => Promise<unknown> } }).__TAURI_INTERNALS__.invoke;
    (window as unknown as { __TAURI_INTERNALS__: { invoke: (cmd: string, args?: Record<string, unknown>) => Promise<unknown> } }).__TAURI_INTERNALS__.invoke = async (cmd, args) => {
      if (cmd === 'replay_workbench_session') {
        const replayed = ((window as unknown as { __replayedIds?: string[] }).__replayedIds ??= []);
        if (typeof args?.sessionId === 'string' && !replayed.includes(args.sessionId)) replayed.push(args.sessionId);
      }
      return origInvoke(cmd, args);
    };
  });

  await page.goto('/');
  await page.getByRole('navigation', { name: '页面' }).getByRole('button', { name: '工作台', exact: true }).click();
  await expect(page.locator('[data-session-id="s1"]')).toBeVisible();
  await expect.poll(async () => page.evaluate(() => (window as unknown as { __replayedIds?: string[] }).__replayedIds ?? [])).toEqual(
    expect.arrayContaining(['s-bg', 's-bell']),
  );

  const trigger = page.locator('[data-inbox-trigger]').first();
  const inbox = page.locator('[data-global-inbox]');

  // 1. While background PTY is actively working (outputActive=true), it is NOT classified as done-unread;
  // once output settles (1.5s idle window), it enters the "done" section.
  await page.evaluate(() => {
    (window as unknown as { __output: (text: string, sessionId?: string) => void }).__output('step 1 working...\r\n', 's-bg');
  });
  await expect(page.locator('[data-session-id="s-bg"]')).toHaveAttribute('title', /正在输出|输出中|运行中|处理中|Streaming|Working/);
  await expect(page.locator('[data-inbox-trigger]')).toHaveCount(0);

  await expect(trigger).toBeVisible();
  await trigger.click();
  await expect(inbox.locator('[data-inbox-section="done"] [data-inbox-item="s-bg"]')).toBeVisible();

  // 2. Single-item mark-read clears s-bg and hides trigger; repeated background TUI repaints/heartbeats must NOT bring it back!
  await inbox.locator('[data-inbox-mark-read="s-bg"]').click();
  await expect(page.locator('[data-inbox-trigger]')).toHaveCount(0);
  await expect(inbox.locator('[data-inbox-empty]')).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(inbox).toHaveCount(0);

  for (let tick = 1; tick <= 3; tick += 1) {
    await page.evaluate((n) => {
      (window as unknown as { __output: (text: string, sessionId?: string) => void }).__output(`\x1b[2K\rheartbeat 00:0${n}\r\n`, 's-bg');
    }, tick);
    await page.waitForTimeout(250);
  }
  await page.waitForTimeout(2000);
  await expect(page.locator('[data-inbox-trigger]')).toHaveCount(0);
  await page.keyboard.press('Control+Shift+I');
  await expect(inbox.locator('[data-inbox-empty]')).toBeVisible();
  await page.keyboard.press('Escape');

  // 3. Explicit OSC 133 command completion (C -> D) un-mutes dismissed PTY and surfaces it again!
  await page.evaluate(() => {
    (window as unknown as { __output: (text: string, sessionId?: string) => void }).__output('\x1b]133;C\x07npm test ok\r\n\x1b]133;D;0\x07', 's-bg');
  });
  await expect(trigger).toBeVisible();
  await trigger.click();
  await expect(inbox.locator('[data-inbox-section="done"] [data-inbox-item="s-bg"]')).toBeVisible();
  await inbox.locator('[data-inbox-mark-all]').click();
  await expect(page.locator('[data-inbox-trigger]')).toHaveCount(0);
  await page.keyboard.press('Escape');

  // Another plain repaint stays muted after mark-all-read.
  await page.evaluate(() => {
    (window as unknown as { __output: (text: string, sessionId?: string) => void }).__output('\x1b[2K\rclock 00:05\r\n', 's-bg');
  });
  await page.waitForTimeout(2000);
  await expect(page.locator('[data-inbox-trigger]')).toHaveCount(0);

  // 4. Viewing s-bg and switching away re-arms unread tracking on subsequent real output.
  await page.locator('[data-session-id="s-bg"]').click();
  await expect(page.locator('[data-session-id="s-bg"]')).toHaveAttribute('aria-selected', 'true');
  await page.locator('[data-session-id="s1"]').click();
  await expect(page.locator('[data-session-id="s1"]')).toHaveAttribute('aria-selected', 'true');

  await page.evaluate(() => {
    (window as unknown as { __output: (text: string, sessionId?: string) => void }).__output('new work after view\r\n', 's-bg');
  });
  await expect(trigger).toBeVisible();
  await trigger.click();
  await expect(inbox.locator('[data-inbox-section="done"] [data-inbox-item="s-bg"]')).toBeVisible();
  await inbox.locator('[data-inbox-mark-read="s-bg"]').click();
  await expect(page.locator('[data-inbox-trigger]')).toHaveCount(0);
  await page.keyboard.press('Escape');

  // 5. Process exit with non-zero code (running: true -> false) un-mutes s-bg into "failed" section,
  // where single mark-read & mark-all-read are available and clear both inbox and Dock attention badge!
  await page.evaluate(() => {
    (window as unknown as { __exit: (code: number | null, sessionId?: string) => void }).__exit(1, 's-bg');
  });
  await expect(trigger).toBeVisible();
  await trigger.click();
  const failedRow = inbox.locator('[data-inbox-section="failed"] [data-inbox-item="s-bg"]');
  await expect(failedRow).toBeVisible();
  await expect(inbox.locator('[data-inbox-mark-all]')).toBeVisible();
  await expect(failedRow.locator('[data-inbox-mark-read="s-bg"]')).toBeVisible();
  await failedRow.locator('[data-inbox-mark-read="s-bg"]').click();
  await expect(inbox.locator('[data-inbox-section="failed"]')).toHaveCount(0);
  await expect(page.locator('[data-inbox-trigger]')).toHaveCount(0);
  await expect.poll(async () => page.evaluate(() => {
    const snaps = (window as unknown as { __attentionSnapshots?: Array<{ sessions?: Array<{ sessionId: string; reason: string | null }> }> }).__attentionSnapshots ?? [];
    const last = snaps[snaps.length - 1];
    return (last?.sessions ?? []).filter((item) => item.reason != null).map((item) => item.sessionId);
  })).not.toContain('s-bg');
  await page.keyboard.press('Escape');

  // 6. High-priority blocking bell on a previously dismissed session is NEVER swallowed by read-mute.
  await page.evaluate(() => {
    (window as unknown as { __output: (text: string, sessionId?: string) => void }).__output('s-bell initial output\r\n', 's-bell');
  });
  await expect(trigger).toBeVisible();
  await trigger.click();
  await inbox.locator('[data-inbox-mark-read="s-bell"]').click();
  await expect(page.locator('[data-inbox-trigger]')).toHaveCount(0);
  await page.keyboard.press('Escape');

  await page.evaluate(() => {
    (window as unknown as { __output: (text: string, sessionId?: string) => void }).__output('\x07', 's-bell');
  });
  await expect(trigger).toBeVisible();
  await trigger.click();
  await expect(inbox.locator('[data-inbox-section="blocking"] [data-inbox-item="s-bell"]')).toBeVisible();
  expect(pageErrors).toEqual([]);
});

test('R13: Background ACP turn completion re-arms dismissed inbox item, stays excluded while running, and failed ACP clears via mark-all-read', async ({ page }) => {
  const pageErrors: string[] = [];
  page.on('pageerror', (err) => pageErrors.push(err.message));

  const mainSnap = snapshot({
    id: 'acp-main',
    toolId: 'codex',
    directory: 'C:/repos/main',
    info: { title: 'Main ACP' },
    timeline: [userMessage('u1', 'Stay here'), agentMessage('a1', 'Ready.')],
  });
  const bgSnap = snapshot({
    id: 'acp-bg',
    toolId: 'codex',
    directory: 'C:/repos/bg',
    state: 'running',
    info: { title: 'Background ACP' },
    timeline: [userMessage('u2', 'Run long task')],
  });

  await installAcpMock(page, { conversations: [mainSnap, bgSnap] });
  await openAcpWorkbench(page);
  await expect(page.locator('[data-session-id="acp-main"]')).toHaveAttribute('aria-selected', 'true');

  const emitAcpStatus = (state: 'running' | 'ready' | 'failed', seq: number, endReason: string = '') =>
    page.evaluate(({ state, seq, endReason }) => {
      (window as unknown as { __acpEvent: (ev: Record<string, unknown>) => void }).__acpEvent({
        sessionId: 'acp-bg',
        seq,
        kind: 'status',
        status: {
          state,
          foreground: { state: state === 'running' ? 'running' : 'unknown', stopReason: null, insertion: { state: 'none', messageId: null, idempotencyKey: null } },
          background: { known: false, items: [] },
          pending: [],
          lastTurnReason: state === 'ready' ? 'end_turn' : '',
          endReason,
        },
      });
    }, { state, seq, endReason });

  // While acp-bg is running (working), inbox has 0 items.
  await expect(page.locator('[data-drag-id="acp-bg"][data-task="working"]')).toBeVisible();
  await expect(page.locator('[data-inbox-trigger]')).toHaveCount(0);

  // Turn 1 finishes (running -> ready) -> enters "done" section.
  await emitAcpStatus('ready', 2);
  const trigger = page.locator('[data-inbox-trigger]').first();
  await expect(trigger).toBeVisible();
  await trigger.click();
  const inbox = page.locator('[data-global-inbox]');
  await expect(inbox.locator('[data-inbox-section="done"] [data-inbox-item="acp-bg"]')).toBeVisible();

  // Mark read -> disappears and trigger hides.
  await inbox.locator('[data-inbox-mark-read="acp-bg"]').click();
  await expect(page.locator('[data-inbox-trigger]')).toHaveCount(0);
  await page.keyboard.press('Escape');

  // Turn 2 starts (ready -> running) -> still not in inbox while running;
  // then finishes (running -> ready) -> re-armed and appears in "done" again!
  await emitAcpStatus('running', 3);
  await expect(page.locator('[data-drag-id="acp-bg"][data-task="working"]')).toBeVisible();
  await expect(page.locator('[data-inbox-trigger]')).toHaveCount(0);
  await emitAcpStatus('ready', 4);
  await expect(trigger).toBeVisible();
  await trigger.click();
  await expect(inbox.locator('[data-inbox-section="done"] [data-inbox-item="acp-bg"]')).toBeVisible();
  await inbox.locator('[data-inbox-mark-read="acp-bg"]').click();
  await expect(page.locator('[data-inbox-trigger]')).toHaveCount(0);
  await page.keyboard.press('Escape');

  // Background ACP fails -> enters "failed" section and clears cleanly via "Mark all read"!
  await emitAcpStatus('failed', 5, 'failed');
  await expect(trigger).toBeVisible();
  await trigger.click();
  await expect(inbox.locator('[data-inbox-section="failed"] [data-inbox-item="acp-bg"]')).toBeVisible();
  await inbox.locator('[data-inbox-mark-all]').click();
  await expect(inbox.locator('[data-inbox-section="failed"]')).toHaveCount(0);
  await expect(page.locator('[data-inbox-trigger]')).toHaveCount(0);
  expect(pageErrors).toEqual([]);
});
