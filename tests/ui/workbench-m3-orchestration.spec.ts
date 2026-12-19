import { expect, freshPage, test } from './sharedPage';
import { agentMessage, installAcpMock, openWorkbench, snapshot, toolItem } from './acpMock';

const ARTIFACT_DIR = '/root/.gemini/antigravity-cli/brain/3fbeb279-d336-416f-b3fa-4b12495b3b04';

test.describe('M3 Desktop Orchestration (R10 Grid, R11 Steer, R12 Side-chat, R13 Compare)', () => {
  freshPage('viewport resize tests 1440px -> 720px -> 1440px grid collapse & auto-restore');

  test('R10: 2-4 pane grid mixes ACP & PTY, collapses gracefully at 720px and auto-restores at 1440px', async ({ page }) => {
    await page.setViewportSize({ width: 1440, height: 900 });
    await installAcpMock(page, {
      conversations: [
        snapshot({ id: 'acp-1', toolId: 'claude_code', directory: 'C:/work/repo', info: { title: 'ACP 一号', updatedAt: null, usage: null } }),
        snapshot({ id: 'acp-2', toolId: 'codex', directory: 'C:/work/repo', info: { title: 'ACP 二号', updatedAt: null, usage: null } }),
        snapshot({ id: 'acp-3', toolId: 'claude_code', directory: 'C:/work/repo', info: { title: 'ACP 三号', updatedAt: null, usage: null } }),
      ],
      sessions: [
        { id: 'pty-4', toolId: 'claude_code', projectId: null, directory: 'C:/work/repo', mode: 'normal', running: true, exitCode: null, startedAt: Date.now() },
      ],
    });
    await openWorkbench(page);

    const canvas = page.locator('[data-grid-topology]');
    await expect(canvas).toHaveAttribute('data-grid-topology', '1');

    // Open Grid Layout Picker and switch to 2-pane vertical (2v).
    await page.locator('[data-grid-picker-trigger]').click();
    await expect(page.locator('[data-grid-picker-popover]')).toBeVisible();
    await page.locator('[data-grid-topology-option="2v"]').click();
    await expect(canvas).toHaveAttribute('data-grid-topology', '2v');
    await expect(page.locator('[data-pane-session]:visible')).toHaveCount(2);

    // Switch to 3-pane (1 main + 2 stacked: 3m).
    await page.locator('[data-grid-picker-trigger]').click();
    await page.locator('[data-grid-topology-option="3m"]').click();
    await expect(canvas).toHaveAttribute('data-grid-topology', '3m');
    await expect(page.locator('[data-pane-session]:visible')).toHaveCount(3);

    // Switch to 4-pane 2x2 grid (4g), mixing ACP & PTY panes freely.
    await page.locator('[data-grid-picker-trigger]').click();
    await page.locator('[data-grid-topology-option="4g"]').click();
    await expect(canvas).toHaveAttribute('data-grid-topology', '4g');
    await expect(page.locator('[data-pane-session]:visible')).toHaveCount(4);

    // Zero horizontal overflow in 4-pane grid.
    const overflowWide = await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
    expect(overflowWide).toBeLessThanOrEqual(1);

    // Capture full-window screenshot of 4-pane mixed ACP+PTY grid.
    await page.screenshot({ path: `${ARTIFACT_DIR}/m3-r10-grid-4pane.png`, fullPage: false });

    // Swap first pane and verify pane order changes cleanly.
    const beforeSwap = await page.locator('[data-pane-session]:visible').evaluateAll((nodes) =>
      nodes.map((node) => ({ id: (node as HTMLElement).dataset.paneSession, col: (node as HTMLElement).style.gridColumn, row: (node as HTMLElement).style.gridRow })),
    );
    await page.locator('[data-pane-swap]').first().click();
    await expect.poll(async () => page.locator('[data-pane-session]:visible').evaluateAll((nodes) =>
      nodes.map((node) => ({ id: (node as HTMLElement).dataset.paneSession, col: (node as HTMLElement).style.gridColumn, row: (node as HTMLElement).style.gridRow })),
    )).not.toEqual(beforeSwap);

    // Shrink desktop window to 720px narrow width -> graceful collapse to 1-pane with zero overflow.
    await page.setViewportSize({ width: 720, height: 800 });
    await expect(canvas).toHaveAttribute('data-grid-topology', '1');
    await expect(canvas).toHaveAttribute('data-grid-collapsed', 'true');
    await expect(page.locator('[data-pane-session]:visible')).toHaveCount(1);
    const overflowNarrow = await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
    expect(overflowNarrow).toBeLessThanOrEqual(1);

    await page.screenshot({ path: `${ARTIFACT_DIR}/m3-r10-grid-narrow-720.png`, fullPage: false });

    // Widen window back to 1440px -> automatically restores the 4-pane 2x2 grid!
    await page.setViewportSize({ width: 1440, height: 900 });
    await expect(canvas).toHaveAttribute('data-grid-topology', '4g');
    await expect(canvas).not.toHaveAttribute('data-grid-collapsed', 'true');
    await expect(page.locator('[data-pane-session]:visible')).toHaveCount(4);

    // Verify grid layout was persisted via save_workbench_grid_layout.
    await expect.poll(() => page.evaluate(() => (window as any).__workbenchGridLayout?.topology)).toBe('4g');
  });

  test('R11: Mid-turn Steer distinguishes native injection vs interrupt fallback and NEVER bypasses pending permissions', async ({ page }) => {
    await page.setViewportSize({ width: 1360, height: 860 });
    await installAcpMock(page, {
      conversations: [
        snapshot({
          id: 'steer-native',
          foreground: { ...snapshot({ id: 'a' }).foreground, actionTurnId: 'turn-1' },
          state: 'running',
          info: { title: '原生纠偏会话', updatedAt: null, usage: null },
          agent: {
            protocolVersion: 2,
            agentInfo: { name: 'native-steer-agent', title: 'Native Steer', version: '1.0' },
            promptCapabilities: { image: false, audio: false, embeddedContext: false },
            sessionCapabilities: { list: true, resume: true, delete: false, close: false, fork: true, steer: true },
            loadSession: false,
            authMethods: [],
            systemPrompt: { append: false, override: false },
            logout: false,
          },
          timeline: [
            { kind: 'message', id: 'u1', role: 'user', text: '重构路由模块', truncated: false, turnId: 'turn-1', subagent: null },
          ],
        }),
        snapshot({
          id: 'steer-guarded',
          state: 'waiting_permission',
          pending: ['perm-1'],
          info: { title: '待审批防绕过会话', updatedAt: null, usage: null },
          timeline: [
            { kind: 'message', id: 'u2', role: 'user', text: '清理构建目录', truncated: false, turnId: 'turn-2', subagent: null },
            toolItem('call-rm', {
              title: '运行命令',
              toolKind: 'execute',
              status: 'pending',
              rawInput: '{"command":"rm -rf dist"}',
              turnId: 'turn-2',
              permission: {
                requestId: 'perm-1',
                turnId: 'turn-2',
                options: [
                  { optionId: 'allow', name: '允许一次', kind: 'allow_once' },
                  { optionId: 'deny', name: '拒绝', kind: 'reject_once' },
                ],
              },
            }),
          ],
        }),
      ],
    });
    await openWorkbench(page);

    // 1) Native mid-turn steering: submits via Steer WITHOUT calling acp_cancel!
    const nativeInput = page.locator('[data-acp-body="steer-native"] [data-acp-input-wrap] textarea');
    await expect(nativeInput).toBeVisible();
    await nativeInput.fill('请优先保留兼容路由');
    const native = page.locator('[data-acp-body="steer-native"]');
    await native.locator('[data-acp-switch-send]').click();
    await expect(native.locator('[data-acp-enqueue]')).toHaveText('补充指导');
    await native.locator('[data-acp-enqueue]').click();

    await expect.poll(() => page.evaluate(() => (window as any).__acpTest.steered)).toEqual([['steer-native', '请优先保留兼容路由']]);
    expect(await page.evaluate(() => (window as any).__acpTest.cancels)).toEqual([]);

    // 2) Pending approval safety guard: attempting Steer while permission is pending MUST NOT cancel or bypass approval!
    await page.locator('[role="tab"][data-session-id="steer-guarded"]').click();
    const guardedInput = page.locator('[data-acp-body="steer-guarded"] [data-acp-input-wrap] textarea');
    await expect(guardedInput).toBeVisible();
    await guardedInput.fill('改为只删除临时缓存');
    const guarded = page.locator('[data-acp-body="steer-guarded"]');
    await expect(guarded.locator('[data-acp-switch-send]')).toHaveCount(0);
    await guarded.locator('[data-acp-enqueue]').click();
    await expect(guardedInput).toHaveValue('');
    expect(await page.evaluate(() => (window as any).__acpTest.cancels)).toEqual([]);
    expect(await page.evaluate(() => (window as any).__acpTest.answers)).toEqual([]);
  });

  test('R12: Side-chat supports native fork (ephemeral cleanup) and fallback mode with Promote to session', async ({ page }) => {
    await page.setViewportSize({ width: 1360, height: 860 });
    await installAcpMock(page, {
      conversations: [
        snapshot({
          id: 'main-forkable',
          nativeSessionId: 'native-fork-1',
          info: { title: '支持分叉的主会话', updatedAt: null, usage: null },
          agent: {
            protocolVersion: 1,
            agentInfo: null,
            promptCapabilities: { image: false, audio: false, embeddedContext: false },
            sessionCapabilities: { list: true, resume: true, delete: false, close: false, fork: true },
            loadSession: false,
            authMethods: [],
            systemPrompt: { append: false, override: false },
            logout: false,
          },
          timeline: [
            { kind: 'message', id: 'u1', role: 'user', text: '检查认证中间件', truncated: false, turnId: 'turn-1', subagent: null, protocolBound: true },
            agentMessage('a1', '认证中间件已检查完成，Token 过期校验在 auth.ts 第 42 行。', { turnId: 'turn-1' }),
            { kind: 'turn', id: 'end-1', reason: 'end_turn', turnId: 'turn-1' },
          ],
        }),
        snapshot({
          id: 'main-nofork',
          nativeSessionId: 'native-nofork-1',
          info: { title: '不支持分叉的会话', updatedAt: null, usage: null },
          agent: {
            protocolVersion: 1,
            agentInfo: null,
            promptCapabilities: { image: false, audio: false, embeddedContext: false },
            sessionCapabilities: { list: false, resume: false, delete: false, close: false, fork: false },
            loadSession: false,
            authMethods: [],
            systemPrompt: { append: false, override: false },
            logout: false,
          },
          timeline: [
            { kind: 'message', id: 'u2', role: 'user', text: '分析慢查询', truncated: false, turnId: 'turn-2', subagent: null },
            agentMessage('a2', 'orders 表缺少复合索引导致全表扫描。', { turnId: 'turn-2' }),
            { kind: 'turn', id: 'end-2', reason: 'end_turn', turnId: 'turn-2' },
          ],
        }),
      ],
    });
    await openWorkbench(page);

    // 1) Forkable session: open Side-chat from message quick action -> mode="fork", ask, verify rail uncluttered, close -> cleaned up.
    await page.locator('[data-acp-body="main-forkable"] [data-acp-message-side-chat]').first().click();
    const forkDrawer = page.locator('[data-acp-body="main-forkable"] [data-acp-side-chat]');
    await expect(forkDrawer).toBeVisible();
    await expect(forkDrawer).toHaveAttribute('data-side-chat-mode', 'fork');
    await forkDrawer.locator('[data-side-chat-input]').fill('第 42 行是否处理了时钟偏移？');
    await forkDrawer.locator('[data-side-chat-send]').click();

    await expect.poll(() => page.evaluate(() => (window as any).__acpTest.forks.length)).toBe(1);
    // Ephemeral side-chat MUST NOT clutter SessionRail!
    await expect(page.locator('[role="tab"][data-session-id]')).toHaveCount(2);

    await page.screenshot({ path: `${ARTIFACT_DIR}/m3-r12-side-chat-fork.png`, fullPage: false });

    // Closing ephemeral Side-chat cleans up the temporary subprocess via acp_close.
    await forkDrawer.locator('[data-side-chat-close]').click();
    await expect(forkDrawer).toHaveCount(0);
    await expect.poll(() => page.evaluate(() => (window as any).__acpTest.closes.length)).toBe(1);

    // 2) Unsupported fork session: open Side-chat -> transparent fallback notice -> ask -> Promote to session!
    await page.locator('[role="tab"][data-session-id="main-nofork"]').click();
    await page.locator('[data-acp-body="main-nofork"] [data-acp-message-side-chat]').first().click();
    const fallbackDrawer = page.locator('[data-acp-body="main-nofork"] [data-acp-side-chat]');
    await expect(fallbackDrawer).toBeVisible();
    await expect(fallbackDrawer).toHaveAttribute('data-side-chat-mode', 'fallback');
    await expect(fallbackDrawer.locator('[data-side-chat-fallback-notice]')).toBeVisible();

    await fallbackDrawer.locator('[data-side-chat-input]').fill('复合索引应该按哪两个字段排序？');
    await fallbackDrawer.locator('[data-side-chat-send]').click();
    await expect(fallbackDrawer.locator('[data-side-chat-promote]')).toBeEnabled();
    await expect(page.locator('[role="tab"][data-session-id]')).toHaveCount(2);

    // Promote to regular session -> joins SessionRail cleanly!
    await fallbackDrawer.locator('[data-side-chat-promote]').click();
    await expect(fallbackDrawer).toHaveCount(0);
    await expect(page.locator('[role="tab"][data-session-id]')).toHaveCount(3);
  });

  test('R13: Multi-Agent Parallel Worktree Compare launches 3 candidates in grid, shows Summary, Adopts, and guards dirty cleanup', async ({ page }) => {
    await page.setViewportSize({ width: 1440, height: 900 });
    await installAcpMock(page, {
      conversations: [],
      sessions: [],
    });

    // Inject mock Git repo project, base preview, worktree changes, and dirty/clean cleanup inspections synchronously after installAcpMock.
    await page.addInitScript(() => {
      const internals = (window as any).__TAURI_INTERNALS__;
      if (!internals?.invoke) return;
      const origInvoke = internals.invoke.bind(internals);
      const fixture = window as any;
      fixture.__cleanedWorktrees = [];
      fixture.__closedCandidates = [];
      fixture.__inspectionMode = 'pending';
      internals.invoke = async (command: string, args: Record<string, any> = {}) => {
        if (command === 'list_projects') {
          return [{ id: 'proj-git', name: 'cliora-repo', path: 'C:/work/cliora-repo', available: true, toolId: 'claude_code', updatedAt: 1 }];
        }
        if (command === 'worktree_base_preview') {
          const isGit = String(args.directory ?? '').includes('cliora-repo');
          return isGit
            ? { kind: 'default', reference: 'origin/main', commit: 'abc1234', shortCommit: 'abc1234', remote: 'origin', branch: 'main', proposedBranch: 'cliora/compare', degraded: null, configuredDefault: null, candidates: ['origin/main'], available: true, reason: null }
            : { kind: 'default', reference: null, commit: null, shortCommit: null, remote: null, branch: null, proposedBranch: null, degraded: null, configuredDefault: null, candidates: [], available: false, reason: 'not_git_repo' };
        }
        if (command === 'acp_worktree_changes') {
          return {
            available: true,
            reason: null,
            branch: `cliora/${args.sessionId}`,
            truncated: false,
            files: [
              { path: 'src/app.ts', oldPath: null, status: 'modify', staged: false, unstaged: true, additions: 18, deletions: 4 },
              { path: 'src/util.ts', oldPath: null, status: 'add', staged: false, unstaged: true, additions: 32, deletions: 0 },
            ],
          };
        }
        if (command === 'workbench_git_context') {
          return { repository: 'cliora-repo', branch: `cliora/${args.sessionId}`, worktree: `C:/work/cliora-repo-wt-${args.sessionId}` };
        }
        if (command === 'inspect_worktree_cleanup') {
          const path = String(args.path ?? '');
          if (fixture.__inspectionMode === 'pending') {
            await new Promise<void>(resolve => { (fixture.__releaseChecks ??= []).push(resolve); });
          }
          if (fixture.__inspectionMode === 'failed') throw new Error('unavailable');
          const isDirty = path.includes('a1') || fixture.__inspectionMode === 'changed';
          return {
            managed: true,
            worktreePath: path,
            mainCheckout: 'C:/work/cliora-repo',
            branch: isDirty ? 'cliora/a1' : 'cliora/a-3',
            missing: false,
            otherRunningSessions: [],
            dirtyFiles: isDirty ? ['src/app.ts'] : [],
            unmergedCommits: isDirty ? ['def5678'] : [],
            cleanAndMerged: !isDirty,
            detail: null,
          };
        }
        if (command === 'acp_close' || command === 'close_workbench_session') fixture.__closedCandidates.push(args.sessionId);
        if (command === 'cleanup_worktree') {
          if (fixture.__inspectionMode === 'confirm') {
            fixture.__inspectionMode = 'changed';
            return { removed: false, needsConfirmation: true, detail: 'Content changed after inspection' };
          }
          (window as any).__cleanedWorktrees.push({ path: args.path, confirm: args.confirm });
          return { removed: true };
        }
        return origInvoke(command, args);
      };
    });

    await openWorkbench(page);

    // Toggle Multi-Agent Compare in the launcher.
    await page.locator('[data-launcher-compare-toggle]').click();
    await expect(page.locator('[data-compare-launcher]')).toBeVisible();

    // Outside a Git repo (__home), Compare is disabled with clear reason.
    await expect(page.locator('[data-compare-disabled-reason]')).toBeVisible();

    // Pick the Git repo project -> Compare becomes enabled and shows base ref.
    await page.getByRole('button', { name: '工作目录 / 项目' }).click();
    await page.getByRole('option', { name: /cliora-repo/ }).click();
    await expect(page.locator('[data-compare-base-ref]')).toBeVisible();

    // Add a 3rd candidate (total 3), enter shared prompt, and launch parallel Compare Group!
    await page.locator('[data-compare-add-candidate]').click();
    await expect(page.locator('[data-compare-candidate-row]')).toHaveCount(3);
    await page.locator('textarea').first().fill('为登录流程补充速率限制与单元测试');
    // No ordinary send button or hotkey can launch a single task in compare mode.
    await expect(page.locator('[data-launcher-submit]')).toHaveCount(0);
    await page.locator('[data-launcher-input]').press('Control+Enter');
    await expect(page.locator('[data-compare-launcher]')).toBeVisible();
    expect(await page.evaluate(() => (window as any).__acpTest.launches)).toHaveLength(0);
    await page.locator('[data-compare-launch-submit]').click();

    // All 3 candidates launch in isolated Worktrees and auto-open in 3-pane grid!
    const canvas = page.locator('[data-grid-topology]');
    await expect(canvas).toHaveAttribute('data-grid-topology', '3c');
    await expect(page.locator('[data-pane-session]:visible')).toHaveCount(3);

    // Collapsible Compare Group appears in SessionRail.
    const compareGroupEl = page.locator('[data-group-kind="compare"]').first();
    await expect(compareGroupEl).toBeVisible();

    // Open Compare Summary Drawer and verify per-candidate stats, adopt candidate #2, and safe cleanup!
    await compareGroupEl.locator('[data-compare-group-summary]').click();
    const summaryDrawer = page.locator('[data-compare-summary-drawer]');
    await expect(summaryDrawer).toBeVisible();
    await expect(summaryDrawer.locator('[data-compare-summary-card]')).toHaveCount(3);

    const cards = summaryDrawer.locator('[data-compare-summary-card]');
    const evidence = ['git status', 'npm test', 'cargo test'].map((title, index) => toolItem('check', {
      title, toolKind: 'execute', status: 'completed',
      content: [{ type: 'text', text: 'Exit code: ' + (index === 1 ? 2 : 0), truncated: false }],
    }));
    await page.evaluate(items => items.forEach((item, index) => {
      (window as any).__acpSessionState(['a1', 'a-2', 'a-3'][index], { seq: 2, timeline: [item] });
    }), evidence);
    await expect(cards.nth(0).locator('[data-verification=notRun]')).toBeVisible();
    await expect(cards.nth(1).locator('[data-verification=failed]')).toBeVisible();
    await expect(cards.nth(2).locator('[data-verification=passed]')).toBeVisible();
    await cards.nth(1).locator('[data-verification] summary').click();
    await expect(cards.nth(1).locator('[data-check-source]')).toContainText('退出码 2');
    await cards.nth(1).locator('[data-check-source]').click();
    await expect(page.locator('[data-acp-body=a-2] [data-item-id="tool:check"][data-located]')).toBeInViewport();
    await compareGroupEl.locator('[data-compare-group-summary]').click();

    await page.screenshot({ path: `${ARTIFACT_DIR}/m3-r13-compare-summary.png`, fullPage: false });

    // A real end event freezes the duration even if the drawer is reopened.
    await page.evaluate(() => (window as any).__acpSessionState('a1', { seq: 3, state: 'ready', lastTurnReason: 'end_turn' }));
    const duration = summaryDrawer.locator('[data-compare-duration]').first();
    await expect(duration).toHaveAttribute('data-compare-duration', /^\d+$/);
    const finished = await duration.getAttribute('data-compare-duration');
    await summaryDrawer.locator('[data-compare-summary-close]').click();
    await compareGroupEl.locator('[data-compare-group-summary]').click();
    await expect(duration).toHaveAttribute('data-compare-duration', finished!);

    // Adopt the 2nd candidate -> cleanup section appears for the 2 rejected candidates.
    await summaryDrawer.locator('[data-compare-adopt]').nth(1).click();
    await expect(summaryDrawer.locator('[data-compare-cleanup-section]')).toBeVisible();
    await expect(summaryDrawer.locator('[data-compare-cleanup-row]')).toHaveCount(2);

    const cleanup = summaryDrawer.locator('[data-compare-cleanup-submit]');
    await page.waitForFunction(() => (window as any).__releaseChecks?.length === 2);
    await expect(cleanup).toBeDisabled();
    await page.evaluate(() => {
      const fixture = window as any;
      fixture.__inspectionMode = 'failed';
      fixture.__releaseChecks.forEach((resolve: () => void) => resolve());
    });
    await expect(summaryDrawer.getByText(/无法确认工作树状态/)).toHaveCount(2);
    await expect(cleanup).toBeDisabled();
    await page.evaluate(() => { (window as any).__inspectionMode = 'clean'; });
    await summaryDrawer.locator('[data-compare-check-again]').click();
    await expect(cleanup).toBeEnabled();

    // Trying to clean up without confirming the dirty rejected worktree is safely blocked!
    await summaryDrawer.locator('[data-compare-cleanup-submit]').click();
    await expect(summaryDrawer.locator('[data-compare-cleanup-error]')).toBeVisible();
    expect(await page.evaluate(() => (window as any).__cleanedWorktrees.length)).toBe(0);

    // The selected clean tree turns dirty just before the native delete.
    // A resolved IPC is not proof that anything was actually removed.
    await summaryDrawer.locator('[data-compare-cleanup-row]').first().locator('input').first().uncheck();
    await page.evaluate(() => { (window as any).__inspectionMode = 'confirm'; });
    await cleanup.click();
    await expect(summaryDrawer.locator('[data-compare-cleanup-error]')).toContainText('Content changed after inspection');
    await expect(summaryDrawer.locator('[data-compare-cleanup-row]')).toHaveCount(2);
    await expect(summaryDrawer.locator('[data-compare-cleanup-done]')).toHaveCount(0);
    expect(await page.evaluate(() => (window as any).__closedCandidates)).toEqual([]);
    await summaryDrawer.locator('[data-compare-cleanup-row]').first().locator('input').first().check();
    await expect(summaryDrawer.locator('[data-compare-confirm-dirty]')).toHaveCount(2);
    await summaryDrawer.locator('[data-compare-confirm-dirty]').first().check();
    await summaryDrawer.locator('[data-compare-confirm-dirty]').last().check();
    await cleanup.click();
    await expect(summaryDrawer.locator('[data-compare-cleanup-done]')).toBeVisible();
    expect(await page.evaluate(() => (window as any).__cleanedWorktrees.length)).toBe(2);
  });
});
