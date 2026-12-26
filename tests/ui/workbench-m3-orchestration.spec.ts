import { expect, freshPage, test } from './sharedPage';
import { agentMessage, installAcpMock, openWorkbench, snapshot, toolItem } from './acpMock';

for (const touch of [false, true]) test.describe(`Narrow pane titles on ${touch ? 'touch' : 'desktop'}`, () => {
  test.use({ hasTouch: touch });
  test('a focused approval pane keeps the title, permission mode and controls in a four-column grid', freshPage('touch context options'), async ({ page }) => {
    await page.setViewportSize({ width: 1520, height: 660 });
    await page.addInitScript(() => localStorage.setItem('cliora:language', 'en'));
    const name = 'Check compatibility of terminal settings across different operating systems';
    await installAcpMock(page, { conversations: [
      snapshot({
        id: 'approval', directory: 'C:/work/customer/operations-dashboard', mode: 'yolo',
        info: { title: name, updatedAt: null, usage: null }, state: 'waiting_permission', pending: ['ask'],
        timeline: [toolItem('build', { title: 'npm run build', toolKind: 'execute', status: 'pending', permission: {
          requestId: 'ask', subject: 'npm run build', description: '', outcome: null,
          options: [{ optionId: 'yes', kind: 'allow_once', name: 'Allow once' }],
        } })],
      }),
      ...['b', 'c', 'd'].map(id => snapshot({ id })),
    ] });
    await page.goto('/');
    await page.getByRole('navigation').getByRole('button', { name: 'Workbench', exact: true }).click();
    await page.evaluate(() => { document.documentElement.dataset.density = 'relaxed'; });
    await page.locator('[data-grid-picker-trigger]').click();
    await page.locator('[data-grid-topology-option="4c"]').click();
    await page.locator('[data-session-id="approval"]').first().click();
    const pane = page.locator('[data-pane-session="approval"]');
    await expect(pane).toHaveAttribute('data-focused', 'true');
    const head = pane.locator('[class*="paneHead"]');
    const title = head.locator('strong');
    const swap = head.locator('[data-pane-swap]');
    await expect(title).toHaveText(name);
    await expect(head.locator('[data-mode="yolo"]')).toBeVisible();
    if (!touch) {
      await page.mouse.move(0, 0);
      expect((await title.boundingBox())!.width).toBeGreaterThan(145);
      await swap.focus();
      await expect(swap).toBeFocused();
    }
    expect((await title.boundingBox())!.width).toBeGreaterThan(100);
    expect(await head.evaluate(el => {
      const buttons = Array.from(el.querySelectorAll('button'));
      return {
        overflow: el.scrollWidth - el.clientWidth,
        visible: buttons.filter(button => {
          const rect = button.getBoundingClientRect();
          return button.contains(document.elementFromPoint(rect.x + rect.width / 2, rect.y + rect.height / 2));
        }).length,
      };
    })).toEqual({ overflow: 0, visible: 3 });
    const close = head.getByRole('button', { name: /Close .* pane/i });
    if (touch) await close.tap();
    else {
      await swap.press('Tab');
      await expect(close).toBeFocused();
      await close.press('Enter');
    }
    await expect(pane).toBeHidden();
    await expect(page.locator('[data-session-id="approval"]').first()).toBeVisible();
  });
});

test.describe('M3 Desktop Orchestration (R10 Grid, R11 Steer, R12 Side-chat, R13 Compare)', () => {
  freshPage('viewport resize tests 1440px -> 720px -> 1440px grid collapse & auto-restore');

  test('the pane picker follows keyboard focus, applies on Enter, and explains a temporary grid', async ({ page }) => {
    await page.setViewportSize({ width: 1360, height: 720 });
    await installAcpMock(page, { conversations: ['a', 'b', 'c', 'd'].map(id => snapshot({ id })) });
    await openWorkbench(page);
    const trigger = page.locator('[data-grid-picker-trigger]');
    const picker = page.getByRole('dialog', { name: '分屏布局' });
    const canvas = page.locator('[data-grid-topology]');
    const option = (id: string) => picker.locator(`[data-grid-topology-option="${id}"]`);
    await trigger.press('Enter');
    await expect(option('1')).toBeFocused();
    await page.keyboard.press('ArrowDown');
    await expect(option('2h')).toBeFocused();
    await page.keyboard.press('ArrowRight');
    await expect(option('2v')).toBeFocused();
    await page.keyboard.press('ArrowDown');
    await expect(option('3m')).toBeFocused();
    await expect(canvas).toHaveAttribute('data-grid-topology', '1');
    await page.keyboard.press('End');
    await expect(option('4c')).toBeFocused();
    await page.keyboard.press('Enter');
    await expect(picker).toHaveCount(0);
    await expect(canvas).toHaveAttribute('data-grid-topology', '4g');
    await expect(trigger).toBeFocused();
    await trigger.press('Enter');
    await expect(option('4c')).toBeFocused();
    await expect(option('4c')).toHaveAttribute('aria-pressed', 'true');
    await expect(picker.getByRole('status')).toContainText('四宫格');
    await expect(picker.locator('[data-grid-add-pane]')).toHaveCount(0);
    await page.keyboard.press('Home');
    await expect(option('1')).toBeFocused();
    await page.keyboard.press('Escape');
    await expect(trigger).toBeFocused();
    await expect(canvas).toHaveAttribute('data-grid-topology', '4g');
    await page.setViewportSize({ width: 1680, height: 720 });
    await expect(canvas).toHaveAttribute('data-grid-topology', '4c');
    await trigger.click();
    await expect(picker.getByRole('status')).toHaveCount(0);
  });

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

    // Single-pane picker trigger is a borderless wireframe icon button without text clutter (R12).
    const gridTrigger = page.locator('[data-grid-picker-trigger]');
    await expect(gridTrigger.locator('svg[data-topology-glyph="2h"]')).toBeVisible();
    await expect(gridTrigger.locator('[data-grid-picker-badge]')).toHaveCount(0);

    // Open Grid Layout Picker and switch to 2-pane vertical (2v).
    await gridTrigger.click();
    const popover = page.locator('[data-grid-picker-popover]');
    await expect(popover).toBeVisible();
    await expect(popover.locator('svg[data-topology-glyph]')).toHaveCount(7);
    await page.locator('[data-grid-topology-option="2v"]').click();
    await expect(canvas).toHaveAttribute('data-grid-topology', '2v');
    await expect(page.locator('[data-pane-session]:visible')).toHaveCount(2);
    await expect(gridTrigger).toHaveAttribute('data-active', 'true');
    await expect(gridTrigger.locator('[data-grid-picker-badge]')).toHaveText('2');

    // Switch to 3-pane (1 main + 2 stacked: 3m).
    await gridTrigger.click();
    await page.locator('[data-grid-topology-option="3m"]').click();
    await expect(canvas).toHaveAttribute('data-grid-topology', '3m');
    await expect(page.locator('[data-pane-session]:visible')).toHaveCount(3);
    await expect(gridTrigger.locator('[data-grid-picker-badge]')).toHaveText('3');

    // Switch to 4-pane 2x2 grid (4g), mixing ACP & PTY panes freely.
    await gridTrigger.click();
    await page.locator('[data-grid-topology-option="4g"]').click();
    await expect(canvas).toHaveAttribute('data-grid-topology', '4g');
    await expect(page.locator('[data-pane-session]:visible')).toHaveCount(4);
    await expect(gridTrigger.locator('[data-grid-picker-badge]')).toHaveText('4');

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
    await expect(gridTrigger).toHaveAttribute('data-collapsed', 'true');
    await expect(gridTrigger.locator('[data-grid-picker-badge]')).toHaveText('1/4');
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
    await native.locator('[data-acp-switch-send]').click();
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

  test('R3: Compare launcher uses observed acpConfigCatalog FilterSelect, SummaryDrawer compares Candidate A vs B, and ultrawide split docks Inspector', async ({ page }) => {
    const pageErrors: string[] = [];
    page.on('pageerror', (err) => pageErrors.push(err.message));

    await page.setViewportSize({ width: 2048, height: 960 });
    await installAcpMock(page, {
      conversations: [
        snapshot({ id: 'sess-wide-1', directory: 'C:/work/cliora-repo', info: { title: '宽屏窗格 1', updatedAt: null, usage: null } }),
        snapshot({ id: 'sess-wide-2', directory: 'C:/work/cliora-repo', info: { title: '宽屏窗格 2', updatedAt: null, usage: null } }),
      ],
      compareDiffs: {
        'src/shared.ts': {
          path: 'src/shared.ts',
          oldPath: null,
          change: 'modify',
          oldText: 'export const strategy = "candidate-a";\n',
          newText: 'export const strategy = "candidate-b";\n',
          isBinary: false,
          truncated: false,
        },
      },
    });
    await page.addInitScript(() => {
      const catalogEntries = [
        {
          toolId: 'claude_code',
          protocol: 'auto',
          updatedAt: Date.now(),
          selectors: [{
            selector: 'model',
            configId: 'model',
            options: [
              { value: 'claude-sonnet-4-5', name: 'Claude Sonnet 4.5' },
              { value: 'claude-opus-4-5', name: 'Claude Opus 4.5' },
            ],
          }],
        },
        {
          toolId: 'codex',
          protocol: 'auto',
          updatedAt: Date.now(),
          selectors: [{
            selector: 'model',
            configId: 'model',
            options: [
              { value: 'gpt-5-codex', name: 'GPT-5 Codex' },
              { value: 'o3-pro', name: 'o3 Pro' },
            ],
          }],
        },
      ];
      const win = window as any;
      const origInvoke = win.__TAURI_INTERNALS__.invoke;
      win.__TAURI_INTERNALS__.invoke = async (command: string, args: any) => {
        if (command === 'acp_config_catalog_list' || command === 'acp_config_catalog_import') {
          return catalogEntries;
        }
        if (command === 'list_projects') {
          return [{ id: 'proj-git', name: 'cliora-repo', path: 'C:/work/cliora-repo', available: true, toolId: 'claude_code', updatedAt: 1 }];
        }
        if (command === 'git_worktrees') {
          return [{ path: 'C:/work/cliora-repo', branch: 'main', head: 'abc1234', current: true, dirty: false, managed: false, label: 'main' }];
        }
        if (command === 'worktree_base_preview') {
          return { kind: 'default', reference: 'origin/main', commit: 'abc1234', shortCommit: 'abc1234', remote: 'origin', branch: 'main', proposedBranch: 'cliora/compare', degraded: null, configuredDefault: null, candidates: ['origin/main'], available: true, reason: null };
        }
        if (command === 'acp_worktree_changes') {
          return {
            available: true,
            reason: null,
            branch: `cliora/${args.sessionId}`,
            files: [{ path: 'src/shared.ts', oldPath: null, status: 'modify', staged: false, unstaged: true, additions: 1, deletions: 1 }],
            truncated: false,
          };
        }
        if (command === 'workbench_git_context') {
          return { repository: 'cliora-repo', branch: `cliora/${args.sessionId}`, worktree: `C:/work/cliora-repo-wt-${args.sessionId}` };
        }
        return origInvoke(command, args);
      };
    });
    await openWorkbench(page);

    // 1. Ultrawide 2-pane horizontal split (left | right): Inspector docks side-by-side when pane width >= 860px!
    await page.locator('[data-grid-picker-trigger]').click();
    await page.locator('[data-grid-topology-option="2h"]').click();
    const widePane = page.locator('[data-acp-body="sess-wide-1"]');
    await expect(widePane).toBeVisible();
    await page.locator('[data-tool="inspector"]').click();
    const wideInspector = widePane.locator('[data-acp-inspector]');
    await expect(wideInspector).toBeVisible();
    await expect(wideInspector).toHaveAttribute('data-layout', 'docked');

    // Shrinking viewport below split dock threshold switches Inspector to overlay cleanly.
    await page.setViewportSize({ width: 1200, height: 800 });
    await expect(wideInspector).toHaveAttribute('data-layout', 'overlay');

    // 2. Compare Launcher uses searchable observed FilterSelect for models.
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.getByRole('button', { name: '新建会话', exact: true }).click();
    await page.locator('[data-launcher-compare-toggle]').click();
    await page.getByRole('button', { name: '工作目录 / 项目' }).click();
    await page.getByRole('option', { name: /cliora-repo/ }).click();
    const modelTrigger = page.locator('[data-compare-candidate-model="0"]');
    await expect(modelTrigger).toBeVisible();
    await modelTrigger.click();
    const modelOption = page.getByRole('option', { name: /Claude Sonnet 4\.5|GPT-5 Codex/ }).first();
    await expect(modelOption).toBeVisible();
    await modelOption.click();

    // Launch compare & verify Candidate A vs B diff in CompareSummaryDrawer!
    await page.locator('[data-launcher-input]').fill('实现策略对比');
    await page.locator('[data-compare-launch-submit]').click();
    const summaryTrigger = page.locator('[data-compare-group-summary]').first();
    await expect(summaryTrigger).toBeVisible();
    await summaryTrigger.click();
    const summaryDrawer = page.locator('[data-compare-summary-drawer]');
    await expect(summaryDrawer).toBeVisible();

    const abSection = summaryDrawer.locator('[data-compare-ab-section]');
    await expect(abSection).toBeVisible();
    await abSection.locator('[data-compare-ab-toggle]').click();
    await expect(abSection.locator('[data-compare-ab-file="src/shared.ts"]')).toBeVisible();
    await expect(abSection.locator('[data-compare-ab-diff]')).toContainText('candidate-a');
    await expect(abSection.locator('[data-compare-ab-diff]')).toContainText('candidate-b');

    expect(pageErrors).toEqual([]);
  });
});
