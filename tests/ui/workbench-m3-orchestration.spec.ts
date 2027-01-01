import { expect, freshPage, test } from './sharedPage';
import { installAcpMock, openWorkbench, snapshot, toolItem } from './acpMock';
import { chooseGridLayout, openGridPicker, openStageMenuGridEntry } from './stageMenu';
import { mock } from '../../scripts/capture-ui-mock.mjs';
import { installFlowFixture } from '../../scripts/capture-flow-fixtures.mjs';
import { installPromptFixtureBridge } from '../../scripts/capture-prompt-fixtures.mjs';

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

    // The title bar has no layout button: More names the layout and says how many panes it shows.
    const more = page.locator('[data-tool="more"]');
    const expectEntry = async (text: string, description?: string) => {
      const entry = await openStageMenuGridEntry(page);
      await expect(entry).toHaveText(text);
      if (description) {
        await expect(entry).toHaveAttribute('aria-description', description);
        expect(await entry.locator('[class*="menuCount"]').evaluate((node) => node.scrollWidth - node.clientWidth)).toBeLessThanOrEqual(0);
      }
      expect(await page.locator('[data-workbench-menu="root"]').getByRole('menuitem').count()).toBeLessThanOrEqual(9);
      await page.keyboard.press('Escape');
      await expect(more).toBeFocused();
    };
    await expect(page.locator('header [data-topology-glyph]')).toHaveCount(0);
    await expectEntry('分屏布局');

    // Open Grid Layout Picker and switch to 2-pane vertical (2v).
    const popover = await openGridPicker(page);
    await expect(popover).toBeVisible();
    await expect(popover.locator('svg[data-topology-glyph]')).toHaveCount(7);
    await page.locator('[data-grid-topology-option="2v"]').click();
    await expect(canvas).toHaveAttribute('data-grid-topology', '2v');
    await expect(page.locator('[data-pane-session]:visible')).toHaveCount(2);
    await expect(more).toBeFocused();
    await expectEntry('分屏布局2', '2 个窗格');

    // Switch to 3-pane (1 main + 2 stacked: 3m).
    await chooseGridLayout(page, '3m');
    await expect(canvas).toHaveAttribute('data-grid-topology', '3m');
    await expect(page.locator('[data-pane-session]:visible')).toHaveCount(3);
    await expectEntry('分屏布局3', '3 个窗格');

    // Switch to 4-pane 2x2 grid (4g), mixing ACP & PTY panes freely.
    await chooseGridLayout(page, '4g');
    await expect(canvas).toHaveAttribute('data-grid-topology', '4g');
    await expect(page.locator('[data-pane-session]:visible')).toHaveCount(4);
    await expectEntry('分屏布局4', '4 个窗格');

    // Zero horizontal overflow in 4-pane grid.
    const overflowWide = await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
    expect(overflowWide).toBeLessThanOrEqual(1);

    // Capture full-window screenshot of 4-pane mixed ACP+PTY grid.
    await page.screenshot({ path: test.info().outputPath('m3-r10-grid-4pane.png'), fullPage: false });

    // Swap first pane and verify pane order changes cleanly.
    const beforeSwap = await page.locator('[data-pane-session]:visible').evaluateAll((nodes) =>
      nodes.map((node) => ({ id: (node as HTMLElement).dataset.paneSession, col: (node as HTMLElement).style.gridColumn, row: (node as HTMLElement).style.gridRow })),
    );
    await page.locator('[data-pane-head]').first().hover();
    await page.locator('[data-pane-swap]').first().click();
    await expect.poll(async () => page.locator('[data-pane-session]:visible').evaluateAll((nodes) =>
      nodes.map((node) => ({ id: (node as HTMLElement).dataset.paneSession, col: (node as HTMLElement).style.gridColumn, row: (node as HTMLElement).style.gridRow })),
    )).not.toEqual(beforeSwap);

    // Shrink desktop window to 720px narrow width -> graceful collapse to 1-pane with zero overflow.
    await page.setViewportSize({ width: 720, height: 800 });
    await expect(canvas).toHaveAttribute('data-grid-topology', '1');
    await expect(canvas).toHaveAttribute('data-grid-collapsed', 'true');
    // The entry says why the split is folded, in a line of its own.
    await expectEntry('分屏布局窗口较窄，暂时只显示当前会话。拉宽后恢复分屏。1/4', '当前显示 1 个窗格，共 4 个');
    await expect(page.locator('[data-pane-session]:visible')).toHaveCount(1);
    const overflowNarrow = await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
    expect(overflowNarrow).toBeLessThanOrEqual(1);

    await page.screenshot({ path: test.info().outputPath('m3-r10-grid-narrow-720.png'), fullPage: false });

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
    await expect(native.locator('[data-acp-enqueue]')).toHaveAttribute('title', /Enter 排队发送 · (Ctrl|⌘)\+Enter 补充指导/);
    await native.locator('[data-acp-switch-send]').click();
    await expect(native.locator('[data-acp-enqueue]')).toHaveAttribute('title', /^Enter 补充指导/);
    await expect(native.locator('[data-acp-enqueue]')).toHaveText('补充指导');
    await native.locator('[data-acp-enqueue]').click();

    await expect.poll(() => page.evaluate(() => (window as any).__acpTest.steered)).toEqual([['steer-native', '请优先保留兼容路由']]);
    expect(await page.evaluate(() => (window as any).__acpTest.cancels)).toEqual([]);

    // 2) Pending approval safety guard: focused approval card takes the bottom slot; minimizing to enqueue a follow-up MUST NOT cancel or bypass approval!
    await page.locator('[role="tab"][data-session-id="steer-guarded"]').click();
    const guarded = page.locator('[data-acp-body="steer-guarded"]');
    await expect(guarded.locator('[data-acp-ask-dock="expanded"]')).toBeVisible();
    await guarded.locator('[data-acp-ask-dock="expanded"] button').first().focus();
    await page.keyboard.press('Escape');
    const guardedInput = guarded.locator('[data-acp-input-wrap] textarea');
    await expect(guardedInput).toBeVisible();
    await guardedInput.fill('改为只删除临时缓存');
    await expect(guarded.locator('[data-acp-switch-send]')).toHaveCount(0);
    await expect(guarded.locator('[data-acp-enqueue]')).toHaveAttribute('title', /Enter 排队发送 · (Ctrl|⌘)\+Enter 排队发送/);
    await guarded.locator('[data-acp-enqueue]').click();
    await expect(guardedInput).toHaveValue('');
    expect(await page.evaluate(() => (window as any).__acpTest.cancels)).toEqual([]);
    expect(await page.evaluate(() => (window as any).__acpTest.answers)).toEqual([]);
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
      fixture.__releaseLaunch = [];
      internals.invoke = async (command: string, args: Record<string, any> = {}) => {
        if (command === 'launch_cli') {
          const result = await origInvoke(command, args);
          await new Promise<void>((done) => fixture.__releaseLaunch.push(done));
          return result;
        }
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
    await expect(page.locator('[data-workbench-launcher]')).toBeVisible();

    // R4: Compare toggle is visibly available on the default launcher and also reachable via unified Cmd+K.
    await expect(page.locator('[data-launcher-compare-toggle]')).toBeVisible();
    await expect(page.locator('[data-launcher-compare-exit]')).toHaveCount(0);
    await page.keyboard.press('Control+k');
    const palette = page.locator('[data-command-palette]');
    await expect(palette).toBeVisible();
    await palette.locator('[data-command-id="action:compare"]').click();
    await expect(page.locator('[data-compare-launcher]')).toBeVisible();
    await expect(page.locator('[data-launcher-compare-exit]')).toBeVisible();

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
    // Ordinary single-task submit button stays absent in compare mode; Cmd/Ctrl+Enter launches compare candidates (R4).
    await expect(page.locator('[data-launcher-submit]')).toHaveCount(0);
    await page.locator('[data-launcher-input]').press('Control+Enter');
    // Two independent requests overlap. The third starts as soon as the
    // second settles, even with candidate A still awaiting its IPC response.
    const inflight = () => page.evaluate(() => (window as any).__releaseLaunch.length);
    await expect.poll(inflight).toBe(2);
    await page.evaluate(() => (window as any).__releaseLaunch[1]());
    await expect.poll(inflight).toBe(3);
    await page.evaluate(() => {
      (window as any).__releaseLaunch[2]();
      (window as any).__releaseLaunch[0]();
    });
    const bases = await page.evaluate(() => (window as any).__acpTest.launches.map((request: any) => request.worktree.base));
    expect(bases).toEqual(Array(3).fill({ kind: 'reference', reference: 'abc1234' }));

    // All 3 candidates launch in isolated Worktrees and auto-open in 3-pane grid!
    const canvas = page.locator('[data-grid-topology]');
    await expect(canvas).toHaveAttribute('data-grid-topology', '3c');
    await expect(page.locator('[data-pane-session]:visible')).toHaveCount(3);

    // Collapsible Compare Group appears in SessionRail.
    const compareGroupEl = page.locator('[data-group-kind="compare"]').first();
    await expect(compareGroupEl).toBeVisible();

    // Open the comparison and verify per-candidate stats, adopt candidate #2, and safe cleanup!
    await compareGroupEl.locator('[data-compare-group-summary]').click();
    const summaryDrawer = page.locator('[data-compare-workspace]');
    await expect(summaryDrawer).toBeVisible();
    await expect(summaryDrawer.locator('[data-compare-column]')).toHaveCount(3);

    const cards = summaryDrawer.locator('[data-compare-column]');
    const activity = [
      toolItem('cmd-1', { title: 'git status', toolKind: 'execute', status: 'completed', content: [{ type: 'text', text: 'clean', truncated: false }] }),
      toolItem('cmd-2', { title: 'npm test', toolKind: 'execute', status: 'failed', content: [{ type: 'text', text: 'Exit code: 2', truncated: false }] }),
      toolItem('cmd-3', { title: 'cargo test', toolKind: 'execute', status: 'completed', content: [{ type: 'text', text: 'ok', truncated: false }] }),
    ];
    await page.evaluate(items => items.forEach((item, index) => {
      (window as any).__acpSessionState(['a1', 'a-2', 'a-3'][index], { seq: 2, timeline: [item] });
    }), activity);
    // R1: verification detection badges are removed while objective command/error counters remain.
    await expect(summaryDrawer.locator('[data-verification]')).toHaveCount(0);
    await expect(cards.nth(0)).toContainText('已完成命令 1');
    await expect(cards.nth(1)).toContainText('错误 1');
    await expect(cards.nth(2)).toContainText('已完成命令 1');

    await page.screenshot({ path: test.info().outputPath('m3-r13-compare-summary.png'), fullPage: false });

    // A real end event freezes the duration even if the drawer is reopened.
    await page.evaluate(() => (window as any).__acpSessionState('a1', { seq: 3, state: 'ready', lastTurnReason: 'end_turn' }));
    const duration = summaryDrawer.locator('[data-compare-duration]').first();
    await expect(duration).toHaveAttribute('data-compare-duration', /^\d+$/);
    const finished = await duration.getAttribute('data-compare-duration');
    await page.locator('[data-stage-page="compare"] [data-stage-back]').click();
    await compareGroupEl.locator('[data-compare-group-summary]').click();
    await expect(duration).toHaveAttribute('data-compare-duration', finished!);

    // Adopt the 2nd candidate -> compact bar appears first; cleanup panel opens on demand for the 2 rejected candidates.
    await summaryDrawer.locator('[data-compare-adopt]').nth(1).click();
    await expect(summaryDrawer.locator('[data-compare-adopted-chain]')).toBeVisible();
    await expect(summaryDrawer.locator('[data-compare-cleanup-open]')).toBeVisible();
    await expect(page.locator('[data-compare-cleanup-row]')).toHaveCount(0);
    await summaryDrawer.locator('[data-compare-cleanup-open]').click();
    const cleanupPanel = page.locator('dialog[data-side-panel]');
    await expect(cleanupPanel.locator('[data-compare-cleanup-section]')).toBeVisible();
    await expect(cleanupPanel.locator('[data-compare-cleanup-row]')).toHaveCount(2);

    const cleanup = cleanupPanel.locator('[data-compare-cleanup-submit]');
    await page.waitForFunction(() => (window as any).__releaseChecks?.length === 2);
    await expect(cleanup).toBeDisabled();
    await page.evaluate(() => {
      const fixture = window as any;
      fixture.__inspectionMode = 'failed';
      fixture.__releaseChecks.forEach((resolve: () => void) => resolve());
    });
    await expect(cleanupPanel.getByText(/无法确认工作树状态/)).toHaveCount(2);
    await expect(cleanup).toBeDisabled();
    await page.evaluate(() => { (window as any).__inspectionMode = 'clean'; });
    await cleanupPanel.locator('[data-compare-check-again]').click();
    await expect(cleanup).toBeEnabled();

    // Trying to clean up without confirming the dirty rejected worktree is safely blocked!
    await cleanupPanel.locator('[data-compare-cleanup-submit]').click();
    await expect(cleanupPanel.locator('[data-compare-cleanup-error]')).toBeVisible();
    expect(await page.evaluate(() => (window as any).__cleanedWorktrees.length)).toBe(0);

    // The selected clean tree turns dirty just before the native delete.
    // A resolved IPC is not proof that anything was actually removed.
    await cleanupPanel.locator('[data-compare-cleanup-row]').first().locator('input').first().uncheck();
    await page.evaluate(() => { (window as any).__inspectionMode = 'confirm'; });
    await cleanup.click();
    await expect(cleanupPanel.locator('[data-compare-cleanup-item-error]')).toContainText('Content changed after inspection');
    await expect(cleanupPanel.locator('[data-compare-cleanup-row]')).toHaveCount(2);
    await expect(cleanupPanel.locator('[data-compare-cleanup-done]')).toHaveCount(0);
    expect(await page.evaluate(() => (window as any).__closedCandidates)).toEqual([]);
    await cleanupPanel.locator('[data-compare-cleanup-row]').first().locator('input').first().check();
    await expect(cleanupPanel.locator('[data-compare-confirm-dirty]')).toHaveCount(2);
    await cleanupPanel.locator('[data-compare-confirm-dirty]').first().check();
    await cleanupPanel.locator('[data-compare-confirm-dirty]').last().check();
    await cleanup.click();
    await expect(cleanupPanel.locator('[data-compare-cleanup-done]')).toBeVisible();
    expect(await page.evaluate(() => (window as any).__cleanedWorktrees.length)).toBe(2);
  });

  test('R6: SessionDistillDialog saves directly without conflict and opens wide diff only on memory or Skill conflicts', async ({ page }) => {
    await page.setViewportSize({ width: 1360, height: 860 });
    await page.addInitScript(mock as (theme: string) => Promise<void>, 'light');
    await page.addInitScript(installPromptFixtureBridge);
    await page.addInitScript(installFlowFixture);
    await page.goto('/');
    await page.locator('.nav').getByRole('button', { name: '记录', exact: true }).click();

    const panel = page.locator('dialog[data-side-panel]');
    const openDistill = async (kind: 'prompt' | 'memory' | 'skill') => {
      await page.locator('[data-message-id="m2"]').first().locator(`[data-distill-action="${kind}"]`).click();
      await expect(panel).toBeVisible();
      await expect(panel).toHaveAttribute('data-size', 'medium');
      await expect(panel.locator('[data-flow-step]')).toHaveAttribute('data-flow-step', 'source');
      await expect(panel.locator('[data-distill-preview]')).toHaveCount(0);
    };

    // 1) Prompt saves in one click without forced preview.
    await openDistill('prompt');
    await panel.locator('[data-distill-title]').fill('一键直达提示词');
    await panel.locator('[data-distill-save]').click();
    await expect(panel.locator('[data-flow-step]')).toHaveAttribute('data-flow-step', 'result');
    await panel.getByRole('button', { name: '留在这里' }).click();
    await expect(panel).toHaveCount(0);

    // 2) Conflict-free memory saves in one click.
    await openDistill('memory');
    await panel.locator('[data-distill-memory-id]').fill('fresh_note');
    await panel.locator('[data-distill-save]').click();
    await expect(panel.locator('[data-flow-step]')).toHaveAttribute('data-flow-step', 'result');
    await panel.getByRole('button', { name: '留在这里' }).click();
    await expect(panel).toHaveCount(0);

    // 3) Same-name memory switches to wide diff confirmation before overwriting.
    await page.evaluate(() => { (window as any).__flow.memories.codex['release-ritual'] = '# Existing memory\n'; });
    await openDistill('memory');
    await panel.locator('[data-distill-memory-id]').fill('release-ritual');
    await panel.locator('[data-distill-save]').click();
    await expect(panel).toHaveAttribute('data-size', 'wide');
    await expect(panel.locator('[data-flow-step]')).toHaveAttribute('data-flow-step', 'confirm');
    await expect(panel.locator('[data-write-preview="replace"]')).toContainText('Existing memory');
    await panel.locator('[data-distill-confirm-overwrite]').click();
    await expect(panel.locator('[data-flow-step]')).toHaveAttribute('data-flow-step', 'result');
    await panel.getByRole('button', { name: '留在这里' }).click();
    await expect(panel).toHaveCount(0);

    // 4) Conflict-free Skill draft saves in one click.
    await openDistill('skill');
    await panel.locator('[data-distill-skill-name]').fill('fresh-skill');
    await panel.locator('[data-distill-save]').click();
    await expect(panel.locator('[data-flow-step]')).toHaveAttribute('data-flow-step', 'result');
    await panel.getByRole('button', { name: '留在这里' }).click();
    await expect(panel).toHaveCount(0);

    // 5) Conflicting Skill draft with removed files enters wide diff confirmation and requires overwrite consent.
    await openDistill('skill');
    await panel.locator('[data-distill-skill-name]').fill('code-review');
    await panel.locator('[data-distill-save]').click();
    await expect(panel).toHaveAttribute('data-size', 'wide');
    await expect(panel.locator('[data-flow-step]')).toHaveAttribute('data-flow-step', 'confirm');
    await expect(panel.locator('[data-distill-removed]')).toContainText('references/checklist.md');
    const confirm = panel.locator('[data-distill-confirm]');
    await expect(confirm).toBeDisabled();
    await panel.getByRole('checkbox').check();
    await expect(confirm).toBeEnabled();
    await confirm.click();
    await expect(panel.locator('[data-flow-step]')).toHaveAttribute('data-flow-step', 'result');
    await panel.getByRole('button', { name: '留在这里' }).click();
    await expect(panel).toHaveCount(0);
  });

});
