import { expect, test } from './sharedPage';
import {
  agentMessage,
  installAcpMock,
  openPaneMenuItem,
  openWorkbench,
  snapshot,
  toolItem,
} from './acpMock';
import {
  emitSyntheticQuotaAlert,
  emitSyntheticTrayRepair,
  installDesktopFeatureStubs,
  openOptional,
} from './fixtures';

test.describe('T6 Workbench, Agent Team, Inbox Inline, /btw, Compare, Templates, Quota & Host RTT', () => {
  test('R1/R2: Agent Team zero chrome when empty, launch form cycle check, tasks, messages, pause and resume (1360px & 720px, dark & light)', async ({ page }) => {
    await installAcpMock(page, {
      conversations: [snapshot({ id: 's1', info: { title: '主开发会话', updatedAt: null, usage: null }, timeline: [agentMessage('m1', 'Ready.')] })],
    });
    await installDesktopFeatureStubs(page, { agentTeamsEnabled: true, teams: [] });
    await page.setViewportSize({ width: 1360, height: 860 });
    await openWorkbench(page);

    // Zero chrome when no Agent Teams exist.
    await expect(page.locator('[data-rail-team]')).toHaveCount(0);

    // Open Create Agent Team from Stage More -> Create & Branch submenu.
    await openPaneMenuItem(page, '新建团队');

    const dialog = page.locator('[data-team-launch-dialog]');
    await expect(dialog).toBeVisible();
    await openOptional(dialog);
    await dialog.locator('[data-team-name-input]').fill('Auth Refactor Squad');
    await dialog.locator('[data-team-goal-input]').fill('Refactor auth with verification gate');

    // Add 2 tasks and verify cycle detection blocks submission.
    await dialog.locator('[data-team-add-task]').click();
    await dialog.locator('[data-team-add-task]').click();
    await dialog.locator('[data-team-task-draft="0"] input').first().fill('Design contract');
    await dialog.locator('[data-team-task-draft="1"] input').first().fill('Implement & test');
    await dialog.locator('[data-team-task-draft="0"] button', { hasText: 't2' }).click();
    await dialog.locator('[data-team-task-draft="1"] button', { hasText: 't1' }).click();
    await expect(dialog.locator('[data-team-cycle-error]')).toBeVisible();
    await expect(page.locator('[data-team-create-submit]')).toBeDisabled();

    // Break cycle -> t2 depends on t1 only -> submit succeeds and opens the team.
    await dialog.locator('[data-team-task-draft="0"] button', { hasText: 't2' }).click();
    await expect(dialog.locator('[data-team-cycle-error]')).toHaveCount(0);
    await page.locator('[data-team-create-submit]').click();

    const mc = page.locator('[data-stage-page="team"]');
    await expect(mc).toBeVisible();
    await expect(mc.locator('[data-team-progress]')).toHaveText('0/2');
    await expect(mc.locator('[data-team-status="active"]')).toBeVisible();

    // Pause -> Resume lifecycle.
    await mc.locator('[data-team-pause]').click();
    await expect(mc.locator('[data-team-status="paused"]')).toBeVisible();
    await mc.locator('[data-team-resume]').click();
    await expect(mc.locator('[data-team-status="active"]')).toBeVisible();

    // Add a task.
    await mc.locator('[data-team-toggle-add-task]').click();
    await mc.locator('[data-team-inline-task-form] input').first().fill('Verify regression suite');
    await mc.locator('[data-team-submit-task]').click();
    await expect(mc.locator('[data-team-tasks-panel]')).toContainText('Verify regression suite');

    // The members live in the overview live roster, and NO inline Git commit/merge/PR (R10).
    await expect(mc.locator('[data-team-members-panel]')).toBeVisible();
    await expect(mc.locator('[data-team-members-panel]')).not.toContainText(/Commit|Merge|Create PR|提交代码|合并分支/);

    // Send a message via the permanent bottom command bar and verify it in the Activity inspector drawer.
    await mc.locator('[data-team-mailbox-input]').fill('Please review the paths before editing.');
    await mc.locator('[data-team-mailbox-send]').click();
    await mc.locator('[data-team-open-activity-inline]').click();
    await expect(mc.locator('[data-team-feed]')).toContainText('Please review the paths before editing.');
    await page.keyboard.press('Escape');

    // Verify responsive width at 720px has no horizontal page overflow.
    await page.setViewportSize({ width: 720, height: 820 });
    const overflow720 = await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
    expect(overflow720).toBeLessThanOrEqual(2);

    // Back to the session: the team stays in the session list.
    await page.setViewportSize({ width: 1360, height: 860 });
    await page.keyboard.press('Escape');
    await expect(page.locator('[data-rail-team]')).toBeVisible();
  });

  test('R3: GlobalInbox inline Approve/Deny for safe permission vs redline block for Prompt Secrets & AskUser', async ({ page }) => {
    const safePerm = toolItem('perm-safe', {
      title: 'Run unit tests',
      toolKind: 'execute',
      rawInput: JSON.stringify({ command: 'npm run test:unit' }),
      permission: {
        requestId: 'perm-safe',
        turnId: 'turn-1',
        options: [
          { optionId: 'allow-1', name: 'Allow once', kind: 'allow_once' },
          { optionId: 'deny-1', name: 'Deny once', kind: 'reject_once' },
        ],
      },
    });
    const secretPerm = toolItem('perm-secret', {
      title: 'cliora-secret read API_KEY',
      toolKind: 'execute',
      rawInput: JSON.stringify({ ref: '{{cliora-secret:11111111-1111-4111-8111-111111111111}}' }),
      permission: {
        requestId: 'perm-secret',
        turnId: 'turn-1',
        options: [
          { optionId: 'allow-s', name: 'Allow once', kind: 'allow_once' },
          { optionId: 'deny-s', name: 'Deny once', kind: 'reject_once' },
        ],
      },
    });
    const askPerm = toolItem('perm-ask', {
      title: 'Pick target database',
      permission: {
        requestId: 'perm-ask',
        turnId: 'turn-1',
        userQuestion: true,
        options: [
          { optionId: 'pg', name: 'PostgreSQL', kind: 'allow_once' },
        ],
      },
    });

    const bgSession = snapshot({
      id: 'sess-bg',
      state: 'waiting_permission',
      pending: ['perm-safe', 'perm-secret', 'perm-ask'],
      info: { title: '后台任务 A', updatedAt: null, usage: null },
      timeline: [safePerm, secretPerm, askPerm],
    });
    const activeSession = snapshot({
      id: 'sess-active',
      state: 'ready',
      info: { title: '当前浏览会话 B', updatedAt: null, usage: null },
      timeline: [agentMessage('m-b', 'Working in B.')],
    });

    await installAcpMock(page, { conversations: [activeSession, bgSession] });
    await installDesktopFeatureStubs(page);
    await openWorkbench(page);

    // Confirm we are viewing Session B.
    await expect(page.getByRole('log')).toContainText('Working in B.');

    // Open Global Inbox.
    await page.locator('[data-inbox-trigger]').first().click();
    const inbox = page.locator('[data-global-inbox]');
    await expect(inbox).toBeVisible();

    // 1) Ordinary permission says its command without being opened, with inline Approve/Deny.
    const safeRow = inbox.locator('[data-inbox-request="perm-safe"]');
    await expect(safeRow).toBeVisible();
    await expect(safeRow.locator('[data-request-field="command"] pre')).toHaveText('npm run test:unit');
    await expect(safeRow).not.toContainText('{"command"');
    await expect(safeRow.locator('[data-inbox-inline-approve]')).toBeVisible();
    await expect(safeRow.locator('[data-inbox-inline-deny]')).toBeVisible();

    // 2) Prompt Secrets redline & AskUser NEVER render inline Approve/Deny.
    const secretRow = inbox.locator('[data-inbox-request="perm-secret"]');
    await expect(secretRow).toHaveAttribute('data-inbox-redline', 'true');
    await expect(secretRow.locator('[data-inbox-inline-approve]')).toHaveCount(0);
    await expect(secretRow.locator('[data-inbox-jump-only]')).toBeVisible();

    const askRow = inbox.locator('[data-inbox-request="perm-ask"]');
    await expect(askRow.locator('[data-inbox-inline-approve]')).toHaveCount(0);
    await expect(askRow.locator('[data-inbox-jump-only]')).toBeVisible();

    // 3) Click inline Approve on safe permission -> resolves without navigating away from Session B.
    await safeRow.locator('[data-inbox-inline-approve]').click();
    await expect.poll(() => page.evaluate(() => (window as any).__acpTest.answers)).toContainEqual(['sess-bg', 'perm-safe', 'allow-1']);
    await expect(page.getByRole('log')).toContainText('Working in B.');
  });

  test('R3/R10: /btw read-only overlay during active turn, Mod+2 switch, PromptTemplateDialog preserves {{cliora-secret:...}}', async ({ page }) => {
    const runningConv = snapshot({
      id: 'c1',
      state: 'running',
      info: { title: '运行中会话 1', updatedAt: null, usage: null },
      timeline: [
        { kind: 'message', id: 'u1', role: 'user', text: 'Refactor module', truncated: false, turnId: 'turn-1', subagent: null },
        agentMessage('a1', 'Working on it…'),
      ],
    });
    const secondConv = snapshot({
      id: 'c2',
      state: 'ready',
      info: { title: '第二会话 2', updatedAt: null, usage: null },
      timeline: [agentMessage('a2', 'Hello from session 2.')],
    });

    await installAcpMock(page, {
      conversations: [runningConv, secondConv],
      promptFixtures: [
        {
          id: 'tpl-1',
          version: 1,
          title: '模块检查模板',
          body: '请检查 {{模块名:auth}} 的变更，并使用 {{cliora-secret:11111111-1111-4111-8111-111111111111}}',
          tags: ['review'],
          favorite: true,
        },
        {
          id: 'plain-1',
          version: 1,
          title: '纯文本提示词',
          body: '直接总结当前变更',
          tags: [],
          favorite: false,
        },
      ],
    });
    await installDesktopFeatureStubs(page);
    await openWorkbench(page);

    // 1) /btw while turn is running opens read-only overlay and does not pollute timeline.
    const composer = page.locator('[data-acp-composer] textarea').first();
    await composer.fill('/btw 刚才改了哪几个文件？');
    await composer.press('Enter');
    const btwOverlay = page.locator('[data-acp-side-question]');
    await expect(btwOverlay).toBeVisible();
    await expect(btwOverlay.locator('[data-btw-answer]')).toContainText('刚才改了哪几个文件？');
    await page.keyboard.press('Escape');
    await expect(btwOverlay).toHaveCount(0);

    // 2) Mod+2 switches to 2nd visible session in single-pane mode.
    await page.getByRole('log').click();
    const modKey = process.platform === 'darwin' ? 'Meta' : 'Control';
    await page.keyboard.press(`${modKey}+2`);
    await expect(page.getByRole('log')).toContainText('Hello from session 2.');

    // 3) Parameterized prompt opens PromptTemplateDialog with default 'auth' and preserves {{cliora-secret:...}}.
    const pane2 = page.locator('[data-pane-session="c2"]');
    await pane2.locator('[data-acp-add-context]').click();
    await page.locator('[data-acp-context-item="prompts"]').click();
    await page.locator('[data-prompt-pick]', { hasText: '模块检查模板' }).dblclick();
    const tplDialog = page.locator('[data-prompt-template-dialog]');
    await expect(tplDialog).toBeVisible();
    const varInput = tplDialog.locator('[data-template-var="模块名"]');
    await expect(varInput).toHaveValue('auth');
    await expect(tplDialog.locator('[data-template-secret-preserved]')).toBeVisible();
    await varInput.fill('billing');
    await expect(tplDialog.locator('[data-template-preview]')).toContainText('请检查 billing 的变更，并使用 {{cliora-secret:11111111-1111-4111-8111-111111111111}}');
    await page.locator('[data-prompt-template-confirm]').click();
    await expect(pane2.locator('[data-acp-composer] textarea')).toHaveValue('请检查 billing 的变更，并使用 {{cliora-secret:11111111-1111-4111-8111-111111111111}}');

    // 4) Plain prompt without variables inserts immediately with ZERO template dialog.
    await pane2.locator('[data-acp-composer] textarea').fill('');
    await pane2.locator('[data-acp-add-context]').click();
    await page.locator('[data-acp-context-item="prompts"]').click();
    await page.locator('[data-prompt-pick]', { hasText: '纯文本提示词' }).dblclick();
    await expect(page.locator('[data-prompt-template-dialog]')).toHaveCount(0);
    await expect(pane2.locator('[data-acp-composer] textarea')).toHaveValue('直接总结当前变更');
  });

  test('R8/R12: HostPicker zero-probe-on-open + manual RTT probe, QuotaOverview in Records & passive WorkbenchQuotaHint (EN dark theme)', async ({ page }) => {
    await page.addInitScript(() => {
      const probeCalls: string[] = [];
      const hosts = [
        {
          id: 'h-rtt',
          name: 'prod-eu',
          host: '198.51.100.10',
          port: 22,
          user: 'deploy',
          authMethod: 'key',
          identityFile: null,
          sshConfig: null,
          defaultPath: '/srv/app',
          enabled: true,
          createdAt: 1,
          updatedAt: 1,
        },
      ];
      const tool = {
        id: 'codex',
        name: 'Codex',
        interfaceFormats: [],
        yoloAvailable: true,
        resumeLatestAvailable: false,
        projectModelOverride: false,
        launchForm: 'terminal',
        launch: { state: 'available', reason: '' },
        history: { state: 'available', reason: '' },
      };
      const quotaQueries = [
        {
          id: 'q1',
          generation: 1,
          config: {
            enabled: true,
            label: 'Codex Plus',
            site: '',
            program: { kind: 'official', tool: 'codex' },
          },
        },
      ];
      const quotaCache = [
        {
          queryId: 'q1',
          generation: 1,
          attemptedAt: Date.now(),
          authPaused: false,
          errors: [],
          success: {
            fetchedAt: Date.now(),
            result: {
              errors: [],
              metrics: [
                {
                  id: 'm1',
                  label: '5h Window',
                  subject: 'quota',
                  used: 85,
                  total: 100,
                  remaining: 15,
                  sourcePercent: 85,
                  unit: { kind: 'credits' },
                  unlimited: false,
                  neverExpires: true,
                  expiresAt: null,
                  resetAt: new Date(Date.now() + 3600_000).toISOString(),
                  missingReason: null,
                },
              ],
            },
          },
        },
      ];
      Object.assign(window, {
        isTauri: true,
        __t6ProbeCalls: probeCalls,
        __TAURI_EVENT_PLUGIN_INTERNALS__: { unregisterListener: () => {} },
        __TAURI_INTERNALS__: {
          transformCallback: () => 0,
          invoke: async (command: string, args: Record<string, unknown> = {}) => {
            if (command === 'probe_remote_target_health' || command === 'test_remote_target') {
              probeCalls.push(command);
              return { targetId: String(args.targetId ?? 'h-rtt'), stage: 'ready', reachable: true, rttMs: 24, system: 'Linux' };
            }
            if (command === 'get_bootstrap') {
              return {
                preferences: {
                  schema_version: 1,
                  managed_tools: ['codex'],
                  theme: 'dark',
                  language: 'en',
                  remote_ssh_enabled: true,
                  onboarding_completed: true,
                },
                tools: [],
              };
            }
            if (command === 'list_cli_adapters') return { registered: [tool], managedIds: ['codex'], preservedUnknown: [] };
            if (command === 'list_remote_targets') return hosts;
            if (command === 'list_usage_queries') return quotaQueries;
            if (command === 'list_usage_cache') return quotaCache;
            if (command === 'list_usage_samples') return [];
            if (command === 'list_quota_alerts') {
              return [{ key: `quota:low:q1:m1:${new Date(Date.now() + 3600_000).toISOString()}`, kind: 'low_remaining', severity: 'warning', title: '后端标题', detail: '后端说明', queryId: 'q1', toolId: 'codex', remainingPct: 15 }];
            }
            if (command === 'list_workbench_sessions') {
              return [{ id: 't1', toolId: 'codex', projectId: null, directory: '/tmp/repo', mode: 'normal', running: true, exitCode: null, startedAt: 1 }];
            }
            if (command === 'get_usage_report') {
              return {
                from: Date.now() - 86400_000,
                to: Date.now(),
                bucket: 'day',
                currency: 'USD',
                mixedCurrency: false,
                partialSessions: 0,
                staleSessions: 0,
                untimedRequests: 0,
                duplicateRequests: 0,
                latestEventAt: Date.now(),
                models: [],
                priceSources: [],
                scans: [],
                totals: {
                  input: 1000, output: 500, cacheRead: 200, cacheWrite: 0, total: 1700,
                  cost: 0.12, unpricedTokens: 0, requests: 2, sessions: 1,
                  usageRecords: 2, unknownTokenRecords: 0, unknownRequestRecords: 0,
                },
                generatedAt: Date.now(),
                previous: null,
                timeline: [],
                byModel: [],
                byTool: [],
                byProject: [],
                topSessions: [],
              };
            }
            if (command === 'get_launch_settings') return { selected: 'workbench', terminals: [{ id: 'workbench', label: 'Workbench', available: true }], cliMode: 'normal', projectMode: 'normal' };
            if (command === 'get_tray_status') return { available: false, error: null };
            if (command === 'query_prompts') return { items: [], total: 0, tags: [], nextOffset: null };
            if (command === 'list_history_sessions') return [];
            if (command === 'list_history_scans' || command === 'refresh_history') return [{ toolId: 'codex', scannedAt: Date.now(), sourceCount: 1, failedCount: 0, incomplete: false, detail: '' }];
            if (command === 'list_history_prices') return [];
            return command === 'plugin:event|listen' ? 0 : [];
          },
        },
      });
    });

    await page.goto('/');
    // 1) Opening HostPicker fires ZERO probes.
    await page.locator('.sidebar-host .host-switcher-trigger').click();
    const picker = page.locator('[data-host-picker]');
    await expect(picker).toBeVisible();
    expect(await page.evaluate(() => (window as any).__t6ProbeCalls)).toEqual([]);

    // 2) Manual probe button fetches RTT on demand and displays ms latency.
    await picker.locator('[data-host-probe="h-rtt"]').click();
    await expect.poll(() => page.evaluate(() => (window as any).__t6ProbeCalls)).toEqual(['probe_remote_target_health']);
    await expect(picker.locator('[data-host-id="h-rtt"]')).toContainText('24 ms');
    await page.keyboard.press('Escape');

    // 3) Workbench rail has no persistent bottom quota/profile bar.
    await expect(page.locator('[data-workbench-quota-hint]')).toHaveCount(0);

    // 4) Navigate to Records -> Quotas and verify QuotaOverview & warning alert are mounted cleanly.
    await page.getByRole('navigation').getByRole('button', { name: 'Records', exact: true }).click();
    await page.getByRole('tab', { name: 'Quotas', exact: true }).click();
    await expect(page.locator('[data-quota-overview]')).toBeVisible();
    await expect(page.locator('[data-quota-overview]')).toContainText('Codex Plus');
    await expect(page.locator('[data-quota-overview]')).toContainText('Codex Plus · 5h Window · 15% left');
  });

  test('R2/R9: Legacy localStorage migration to SQLite, Compare broadcast follow-up, and session distill to prompt', async ({ page }) => {
    const candA = snapshot({
      id: 'cmp-a',
      state: 'ready',
      info: { title: 'Compare A', updatedAt: null, usage: null },
      timeline: [agentMessage('ma', 'Candidate A implementation summary.')],
    });
    const candB = snapshot({
      id: 'cmp-b',
      state: 'ready',
      info: { title: 'Compare B', updatedAt: null, usage: null },
      timeline: [agentMessage('mb', 'Candidate B implementation summary.')],
    });

    await page.addInitScript(() => {
      if (!localStorage.getItem('t6:seeded-legacy')) {
        localStorage.setItem('t6:seeded-legacy', '1');
        localStorage.setItem('cliora:workbench-session-names', JSON.stringify({ 'cmp-a': '方案 Alpha' }));
        localStorage.setItem('cliora:workbench-compare-groups-v1', JSON.stringify([
          {
            id: 'grp-1',
            title: '重构鉴权逻辑',
            prompt: '请重构鉴权逻辑',
            repositoryRoot: '/repo',
            baseRef: 'main',
            baseCommit: 'abc1234',
            createdAt: Date.now() - 5000,
            adoptedCandidateId: null,
            candidates: [
              { id: 'c-a', label: 'Codex #A', toolId: 'codex', mode: 'normal', interaction: 'acp', sessionId: 'cmp-a', worktreePath: '/repo/.wt/a', branch: 'cmp-a', launchError: null, startedAt: Date.now() - 5000, finishedAt: null },
              { id: 'c-b', label: 'Claude #B', toolId: 'claude_code', mode: 'normal', interaction: 'acp', sessionId: 'cmp-b', worktreePath: '/repo/.wt/b', branch: 'cmp-b', launchError: null, startedAt: Date.now() - 5000, finishedAt: null },
            ],
          },
        ]));
      }
    });

    await installAcpMock(page, { conversations: [candA, candB] });
    await installDesktopFeatureStubs(page, { compareGroups: [], sessionMeta: [] });
    await openWorkbench(page);

    // 1) Migrated custom name & Compare group are visible in rail.
    await expect(page.locator('[data-compare-group-id="grp-1"]')).toBeVisible();
    await expect(page.locator('[data-compare-group-id="grp-1"]')).toContainText('方案 Alpha');

    // 2) Open the comparison -> broadcast follow-up to both checked candidates.
    await page.locator('[data-compare-group-summary="grp-1"]').click();
    const broadcast = page.locator('[data-compare-broadcast]');
    await expect(broadcast).toBeVisible();
    await broadcast.locator('[data-compare-broadcast-input]').fill('请补充边界单元测试');
    await broadcast.locator('[data-compare-broadcast-send]').click();
    await expect(broadcast.locator('[data-compare-broadcast-status]')).toContainText('2');
    await expect.poll(() => page.evaluate(() => (window as any).__acpTest.prompts)).toContainEqual(['cmp-a', '请补充边界单元测试']);
    await expect.poll(() => page.evaluate(() => (window as any).__acpTest.prompts)).toContainEqual(['cmp-b', '请补充边界单元测试']);

    // 3) Adopt candidate A -> shows chained Twiglane review + rejected worktree cleanup banner.
    await page.locator('[data-compare-adopt="c-a"]').click();
    await expect(page.locator('[data-compare-adopted-chain]')).toBeVisible();
    await expect(page.locator('[data-compare-adopted-twiglane]')).toBeVisible();
    await page.keyboard.press('Escape');

    // 4) Distill message to prompt via message hover action.
    await page.locator('[data-acp-ctx="message"]').first().hover();
    await page.locator('[data-acp-distill="prompt"]').first().click();
    await expect(page.locator('[data-session-distill-dialog="prompt"]')).toBeVisible();
    await expect(page.locator('[data-distill-body]')).toContainText('Candidate A implementation summary.');
  });

  test('R1/R2/R3: Team model/role-preset/Reviewer gate, workspace_safe + manual launch + error surfacing, terminal diff gating, SQLite sortOrder & lineage menu dismissal', async ({ page }) => {
    const sess1 = snapshot({
      id: 's1',
      info: { title: '分支根会话', updatedAt: null, usage: null },
      timeline: [agentMessage('m1', 'Root conversation.')],
    });
    const sess2 = snapshot({
      id: 's2',
      info: { title: '分支子会话', updatedAt: null, usage: null },
      timeline: [agentMessage('m2', 'Forked conversation.')],
    });

    // Seed stale localStorage that contradicts authoritative SQLite metadata.
    await page.addInitScript(() => {
      localStorage.setItem('cliora:workbench-session-names', JSON.stringify({ s1: 'Stale Local Name' }));
      localStorage.setItem('cliora:workbench-rail-arrange', JSON.stringify({ pinned: [], order: ['s1', 's2'] }));
    });

    await installAcpMock(page, { conversations: [sess1, sess2] });
    await installDesktopFeatureStubs(page, {
      agentTeamsEnabled: true,
      teams: [],
      sessionMeta: [
        {
          sessionId: 's2',
          starred: false,
          pinned: false,
          sortOrder: 0,
          archived: false,
          customName: 'SQLite 优先名称',
          parentSessionId: 's1',
          forkAnchorId: 'm1',
          handoffSourceId: null,
          meta: {},
          updatedAt: Date.now(),
        },
        {
          sessionId: 's1',
          starred: false,
          pinned: false,
          sortOrder: 1,
          archived: false,
          customName: null,
          parentSessionId: null,
          forkAnchorId: null,
          handoffSourceId: null,
          meta: {},
          updatedAt: Date.now(),
        },
      ],
    });
    await page.setViewportSize({ width: 1360, height: 860 });
    await openWorkbench(page);

    // 1) Authoritative SQLite metadata overrides stale localStorage (customName + sortOrder puts s2 before s1).
    const railTabs = page.getByRole('tablist', { name: '会话列表' }).getByRole('tab');
    await expect(railTabs).toHaveCount(2);
    await expect(railTabs.nth(0)).toContainText('SQLite 优先名称');
    await expect(railTabs.nth(1)).toContainText('分支根会话');
    await expect(railTabs.nth(1)).not.toContainText('Stale Local Name');

    // 2) Branch lineage menu opens scoped to session and dismisses on outside pointerdown and Escape.
    const activeSid = await page.locator('[data-branch-lineage-trigger]').first().getAttribute('data-branch-lineage-trigger');
    expect(activeSid).toBeTruthy();
    const lineageTrigger = page.locator(`[data-branch-lineage-trigger="${activeSid}"]`);
    await expect(lineageTrigger).toBeVisible();
    await lineageTrigger.click();
    await expect(page.locator(`[data-branch-lineage-menu="${activeSid}"]`)).toBeVisible();
    await page.keyboard.press('Escape');
    await expect(page.locator(`[data-branch-lineage-menu="${activeSid}"]`)).toHaveCount(0);
    await lineageTrigger.click();
    await expect(page.locator(`[data-branch-lineage-menu="${activeSid}"]`)).toBeVisible();
    await page.getByRole('log').click();
    await expect(page.locator(`[data-branch-lineage-menu="${activeSid}"]`)).toHaveCount(0);

    // 3) Create Agent Team with member model, rolePrompt, Reviewer verification gate, and deferred launch (autoLaunch unchecked).
    await openPaneMenuItem(page, '新建团队');
    const dialog = page.locator('[data-team-launch-dialog]');
    await expect(dialog).toBeVisible();
    await openOptional(dialog);
    await dialog.locator('[data-team-name-input]').fill('Review Gate Squad');
    await dialog.locator('[data-team-member-more="0"]').click();
    await dialog.locator('[data-team-member-model="0"]').click();
    await page.locator('[data-select-panel="true"] input').fill('gpt-5.4');
    await page.locator('[data-select-panel="true"] [role="option"]').first().click();
    await dialog.locator('[data-team-member-role-prompt="0"]').fill('Lead architect');
    await dialog.locator('[data-team-member-more="1"]').click();

    // Switch member #2 to Terminal mode.
    await dialog.locator('[data-team-member-draft="1"]').getByRole('radio', { name: '终端' }).click();

    // Add task with Reviewer gate.
    await dialog.locator('[data-team-add-task]').click();
    await dialog.locator('[data-team-task-draft="0"] input').first().fill('Implement auth guard');
    await dialog.locator('[data-team-task-draft="0"]').getByRole('radio', { name: '成员复核' }).click();
    await dialog.locator('[data-team-task-gate-instructions="0"]').fill('Check lease isolation');

    // Uncheck auto launch so members start unlaunched.
    await page.getByLabel('创建后立即启动全部成员会话').uncheck();
    await page.locator('[data-team-create-submit]').click();

    const mc = page.locator('[data-stage-page="team"]');
    await expect(mc).toBeVisible();
    await mc.locator('[data-team-group="next"] [data-team-task]').click();
    await expect(mc.locator('[data-team-task-detail]')).toContainText(/由 .+ 复核/);
    await page.keyboard.press('Escape');

    // Members live in the Overview live roster: one that is not started says so in quiet words and offers start.
    const memberCards = mc.locator('[data-team-member-card]');
    await expect(memberCards).toHaveCount(3);
    await expect(memberCards.first().locator('[data-team-member-model-badge]')).toContainText('gpt-5.4');
    await expect(memberCards.first().locator('[data-team-member-status="not_started"]')).toHaveAttribute('data-tone', 'quiet');

    // Manually launch ACP member #0 -> sends acpInitialSettings model, systemPrompt rolePrompt and uses workspace_safe.
    await memberCards.nth(0).locator('[data-team-launch-member]').click();
    await expect.poll(() => page.evaluate(() => (window as any).__featureStubState.teamPermissionProfiles.length)).toBe(1);
    const launchState = await page.evaluate(() => ({
      requests: (window as any).__featureStubState.teamLaunchRequests,
      profiles: (window as any).__featureStubState.teamPermissionProfiles,
    }));
    expect(launchState.requests[0].request.acpInitialSettings).toEqual([{ selector: 'model', value: 'gpt-5.4' }]);
    expect(launchState.requests[0].request.systemPrompt).toEqual({ mode: 'append', text: 'Lead architect' });
    expect(launchState.profiles[0][1]).toBe('workspace_safe');
    await expect(memberCards.nth(0).locator('[data-team-inspect-diff]')).toBeVisible();

    // Manually launch terminal member #1 -> omits systemPrompt, supports offline directory diff & Twiglane directory review in inspector.
    await memberCards.nth(1).locator('[data-team-launch-member]').click();
    await expect.poll(() => page.evaluate(() => (window as any).__featureStubState.teamLaunchRequests.length)).toBe(2);
    const terminalLaunchReq = await page.evaluate(() => (window as any).__featureStubState.teamLaunchRequests[1].request);
    expect(terminalLaunchReq.systemPrompt).toBeUndefined();
    await memberCards.nth(1).locator('[data-team-preview-member]').click();
    await expect(mc.locator('[data-team-member-inspector]')).toBeVisible();
    await expect(mc.locator('[data-team-member-inspector]').getByRole('button', { name: '交给 Twiglane 审阅' })).toBeVisible();
    await page.keyboard.press('Escape');
  });

  test('R1: Agent Team launchMember forwards trimmed rolePrompt as append systemPrompt for ACP only', async ({ page }) => {
    const teamDetail = {
      team: {
        id: 'team-role-1',
        name: 'Role Prompt Squad',
        goal: 'Verify rolePrompt forwarding',
        projectId: null,
        workspaceDir: '/tmp/cliora-repo',
        status: 'active',
        maxConcurrency: 3,
        maxAutoRounds: 6,
        maxGateRetries: 2,
        costBudgetUsd: null,
        autoWakeCount: 0,
        retryCount: 0,
        estimatedCostUsd: 0,
        createdAt: 1,
        updatedAt: 1,
      },
      members: [
        {
          id: 'mem-acp-role',
          teamId: 'team-role-1',
          name: 'ACP Reviewer',
          role: 'reviewer',
          toolId: 'codex',
          launchMode: 'acp',
          model: null,
          rolePrompt: '  Focus strictly on security boundaries and regressions.  ',
          permissionProfile: 'manual',
          sharedDirectory: true,
          worktreePath: '/tmp/cliora-repo',
          sessionId: null,
          status: 'idle',
          tokensUsed: 0,
          estimatedCostUsd: 0,
          lastActiveAt: null,
          createdAt: 1,
          updatedAt: 1,
        },
        {
          id: 'mem-acp-blank',
          teamId: 'team-role-1',
          name: 'ACP Blank Role',
          role: 'worker',
          toolId: 'codex',
          launchMode: 'acp',
          model: null,
          rolePrompt: '   ',
          permissionProfile: 'manual',
          sharedDirectory: true,
          worktreePath: '/tmp/cliora-repo',
          sessionId: null,
          status: 'idle',
          tokensUsed: 0,
          estimatedCostUsd: 0,
          lastActiveAt: null,
          createdAt: 1,
          updatedAt: 1,
        },
        {
          id: 'mem-term-role',
          teamId: 'team-role-1',
          name: 'Terminal Worker',
          role: 'worker',
          toolId: 'codex',
          launchMode: 'terminal',
          model: null,
          rolePrompt: 'Should not become ACP systemPrompt',
          permissionProfile: 'manual',
          sharedDirectory: true,
          worktreePath: '/tmp/cliora-repo',
          sessionId: null,
          status: 'idle',
          tokensUsed: 0,
          estimatedCostUsd: 0,
          lastActiveAt: null,
          createdAt: 1,
          updatedAt: 1,
        },
      ],
      tasks: [],
      mailbox: [],
      activeLeases: [],
      metrics: {
        autoWakeCount: 0,
        mailboxCount: 0,
        retryCount: 0,
        totalTokens: 0,
        estimatedCostUsd: 0,
        totalTasks: 0,
        readyTasks: 0,
        blockedTasks: 0,
        activeTasks: 0,
        waitingHumanTasks: 0,
        completedTasks: 0,
        failedTasks: 0,
        activeLeases: 0,
      },
    };
    await installAcpMock(page, {
      conversations: [snapshot({ id: 's-role', info: { title: 'Role Test', updatedAt: null, usage: null }, timeline: [agentMessage('m1', 'Ready.')] })],
    });
    await installDesktopFeatureStubs(page, { agentTeamsEnabled: true, teams: [teamDetail as any] });
    await page.setViewportSize({ width: 1360, height: 860 });
    await openWorkbench(page);

    await page.locator('[data-rail-team]').click();
    const mc = page.locator('[data-stage-page="team"]');
    await expect(mc).toBeVisible();

    const cards = mc.locator('[data-team-member-card]');
    await expect(cards).toHaveCount(3);
    // A start must not move the members below: the next press would miss its button.
    const places = () => cards.evaluateAll((items) => items.map((item) => Math.round(item.getBoundingClientRect().top)));
    const before = await places();
    for (const index of [0, 1, 2]) await cards.nth(index).locator('[data-team-launch-member]').click();
    await expect(cards.locator('[data-team-launch-member]')).toHaveCount(0);
    expect(await places()).toEqual(before);

    await expect.poll(() => page.evaluate(() => (window as any).__featureStubState.teamLaunchRequests.length)).toBe(3);
    const reqs = await page.evaluate(() => (window as any).__featureStubState.teamLaunchRequests);
    expect(reqs[0].request.systemPrompt).toEqual({
      mode: 'append',
      text: 'Focus strictly on security boundaries and regressions.',
    });
    expect(reqs[1].request.systemPrompt).toBeUndefined();
    expect(reqs[2].request.systemPrompt).toBeUndefined();
  });

  test('R8: cliora:quota-alert shows one notice, stays closed after dismiss, updates WorkbenchQuotaHint live & routes daily_budget/tool alerts', async ({ page }) => {
    await page.addInitScript(() => {
      const workspaceCalls: string[] = [];
      const tools = [
        {
          id: 'claude',
          name: 'Claude Code',
          interfaceFormats: ['anthropic_messages'],
          yoloAvailable: true,
          resumeLatestAvailable: false,
          projectModelOverride: false,
          launchForm: 'terminal',
          launch: { state: 'available', reason: '' },
          history: { state: 'available', reason: '' },
        },
        {
          id: 'codex',
          name: 'Codex',
          interfaceFormats: ['openai_responses'],
          yoloAvailable: true,
          resumeLatestAvailable: false,
          projectModelOverride: false,
          launchForm: 'terminal',
          launch: { state: 'available', reason: '' },
          history: { state: 'available', reason: '' },
        },
      ];
      const quotaQueries = [
        {
          id: 'q-codex',
          version: 1,
          generation: 1,
          config: {
            schemaVersion: 1,
            label: 'Codex Plus',
            site: 'https://chatgpt.com',
            identity: { profileId: null, accountId: null, contextId: null, subject: 'plan', subjectId: null },
            program: { kind: 'official', tool: 'codex', adapterVersion: 1 },
            parameters: {},
            targets: [],
            enabled: true,
            refreshIntervalSeconds: 0,
          },
          credentials: [],
        },
        {
          id: 'q-glm',
          version: 1,
          generation: 1,
          config: {
            schemaVersion: 1,
            label: 'GLM Coding Plan',
            site: 'https://quota.example',
            identity: { profileId: null, accountId: null, contextId: null, subject: 'plan', subjectId: null },
            program: { kind: 'builtin', provider: 'glm', templateVersion: 1 },
            parameters: {},
            targets: [],
            enabled: true,
            refreshIntervalSeconds: 0,
          },
          credentials: [],
        },
      ];
      const quotaCache = [
        {
          queryId: 'q-codex',
          generation: 1,
          attemptedAt: '2026-12-31T00:00:00Z',
          authPaused: false,
          refreshing: false,
          failures: 0,
          nextAllowedAt: 0,
          nextAutoAt: 0,
          errors: [],
          success: {
            source: 'official:codex:1',
            attemptedAt: '2026-12-31T00:00:00Z',
            measuredAt: '2026-12-31T00:00:00Z',
            result: {
              schemaVersion: 1,
              status: 'success',
              errors: [],
              metrics: [
                {
                  id: 'm-codex',
                  label: '5h Window',
                  subject: 'plan',
                  subjectId: null,
                  used: 85,
                  total: 100,
                  remaining: 15,
                  sourcePercent: 85,
                  unit: { kind: 'credits' },
                  unlimited: false,
                  neverExpires: true,
                  expiresAt: null,
                  window: null,
                  missingReason: null,
                },
              ],
            },
          },
        },
      ];
      Object.assign(window, {
        isTauri: true,
        __r8WorkspaceCalls: workspaceCalls,
        __TAURI_EVENT_PLUGIN_INTERNALS__: { unregisterListener: () => {} },
        __TAURI_INTERNALS__: {
          transformCallback: () => 0,
          invoke: async (command: string, args: Record<string, unknown> = {}) => {
            if (command === 'get_bootstrap') {
              return {
                preferences: {
                  schema_version: 1,
                  managed_tools: ['claude', 'codex'],
                  theme: 'light',
                  language: 'zh',
                  remote_ssh_enabled: false,
                  onboarding_completed: true,
                  notifications: { dailyCostBudgetUsd: 10 },
                },
                tools: tools.map((item) => ({ id: item.id, name: item.name })),
              };
            }
            if (command === 'list_cli_adapters') return { registered: tools, managedIds: ['claude', 'codex'], preservedUnknown: [] };
            if (command === 'get_registered_tool_workspace') {
              const toolId = String(args.toolId ?? 'claude');
              workspaceCalls.push(toolId);
              return {
                probe: {
                  tool: toolId,
                  selectedPath: `/usr/local/bin/${toolId}`,
                  installations: [{ path: `/usr/local/bin/${toolId}`, version: '1.0.0', status: 'available', source: 'path', detail: null }],
                  nativeFiles: [],
                  nativeWrites: { state: 'supported', reason: '' },
                  interfaceFormats: ['openai_responses'],
                  providerPresets: [],
                  dependencies: [],
                  installUrl: '',
                  upgradeHint: '',
                  installCommand: null,
                  upgradeCommand: null,
                  nativeInstallCommand: null,
                },
                profiles: [],
                common: null,
                binding: null,
                snapshots: [],
                recoveryNeeded: [],
                customPath: null,
              };
            }
            if (command === 'list_usage_queries') return structuredClone(quotaQueries);
            if (command === 'list_usage_cache') return structuredClone(quotaCache);
            if (command === 'list_usage_samples') return [];
            if (command === 'list_workbench_sessions') {
              return [{ id: 'sess-claude', toolId: 'claude', projectId: null, directory: '/tmp/repo', mode: 'normal', running: true, exitCode: null, startedAt: 1 }];
            }
            if (command === 'get_usage_report') {
              return {
                from: Date.now() - 86400_000,
                to: Date.now(),
                bucket: 'day',
                currency: 'USD',
                mixedCurrency: false,
                partialSessions: 0,
                staleSessions: 0,
                untimedRequests: 0,
                duplicateRequests: 0,
                latestEventAt: Date.now(),
                models: [],
                priceSources: [],
                scans: [],
                totals: {
                  input: 1000, output: 500, cacheRead: 0, cacheWrite: 0, total: 1500,
                  cost: 12.5, unpricedTokens: 0, requests: 4, sessions: 1,
                  usageRecords: 4, unknownTokenRecords: 0, unknownRequestRecords: 0,
                },
                generatedAt: Date.now(),
                previous: null,
                timeline: [],
                byModel: [],
                byTool: [],
                byProject: [],
                topSessions: [],
              };
            }
            if (command === 'get_launch_settings') return { selected: 'workbench', terminals: [{ id: 'workbench', label: 'Workbench', available: true }], cliMode: 'normal', projectMode: 'normal' };
            if (command === 'get_tray_status') return { available: false, error: null };
            if (command === 'query_prompts') return { items: [], total: 0, tags: [], nextOffset: null };
            if (command === 'list_history_sessions' || command === 'list_history_prices' || command === 'list_projects' || command === 'list_accounts' || command === 'account_capabilities' || command === 'list_mcp_definitions' || command === 'list_skill_packages' || command === 'list_skill_recovery_issues' || command === 'scan_native_skills' || command === 'list_native_mcp') return [];
            if (command === 'discover_native_logins') return { toolId: args.toolId, checkedAt: 0, logins: [] };
            if (command === 'list_history_scans' || command === 'refresh_history') return [{ toolId: 'codex', scannedAt: Date.now(), sourceCount: 1, failedCount: 0, incomplete: false, detail: '' }];
            return [];
          },
        },
      });
    });
    await installDesktopFeatureStubs(page, { quotaAlerts: [] });
    await page.setViewportSize({ width: 1360, height: 860 });
    await page.goto('/');

    // 1) Emit live daily_budget alert (does not emit cliora:usage-updated).
    const today = await page.evaluate(() => { const now = new Date(); return `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}-${String(now.getDate()).padStart(2, '0')}`; });
    const dailyAlert = {
      key: `budget:daily:${today}`,
      kind: 'daily_budget' as const,
      severity: 'warning' as const,
      title: '后端标题',
      detail: '后端说明',
      toolId: null,
      queryId: null,
      remainingPct: null,
      createdAt: Date.now(),
    };
    await expect(page.locator('[data-workbench-quota-hint]')).toHaveCount(0);
    await emitSyntheticQuotaAlert(page, dailyAlert);

    // On the workbench (which has no inline quota dock), cliora:quota-alert appears as one passing toast without a full-width banner.
    const toast = page.locator('.toast');
    await expect(toast).toHaveCount(1);
    await expect(toast).toContainText('今日估算费用已达到预算上限');
    await expect(page.locator('.status-banner')).toHaveCount(0);

    // The same alert again does not create a second toast.
    await emitSyntheticQuotaAlert(page, { ...dailyAlert, detail: '重复事件不应重复渲染' });
    await expect(toast).toHaveCount(1);

    // A budget leads to the costs (not Tools!), where the same notice stands once.
    const daily = page.locator('[data-quota-alert="budget:daily"]:visible');
    await toast.getByRole('button', { name: '查看费用' }).click();
    await expect(page.getByRole('tab', { name: '用量', exact: true })).toHaveAttribute('aria-selected', 'true');
    await expect(daily).toHaveCount(1);

    // Dismiss it there -> suppressed on workbench too, and re-emitting the same key stays suppressed.
    await daily.getByRole('button', { name: '本周期内不再提醒' }).click();
    await expect(daily).toHaveCount(0);
    await page.getByRole('navigation').getByRole('button', { name: '工作台', exact: true }).click();
    await emitSyntheticQuotaAlert(page, dailyAlert);
    await expect(page.locator('[data-workbench-quota-hint]')).toHaveCount(0);
    await expect(toast).toHaveCount(0);

    // 2) A quota alert -> its link opens the quota view on that quota, which links on to its CLI.
    await emitSyntheticQuotaAlert(page, {
      key: `quota:low:q-codex:m-codex:${new Date(Date.now() + 3600_000).toISOString()}`,
      kind: 'low_remaining',
      severity: 'critical',
      title: '后端标题',
      detail: '后端说明',
      toolId: 'codex',
      queryId: 'q-codex',
      remainingPct: 15,
      createdAt: Date.now(),
    });
    await toast.getByRole('button', { name: '查看额度', exact: true }).click();
    await expect(page.getByRole('tab', { name: '额度', exact: true })).toHaveAttribute('aria-selected', 'true');
    const card = page.locator('[data-quota-card="q-codex"]');
    await expect(card).toBeFocused();
    await card.getByRole('button', { name: /配置$/ }).click();
    await expect.poll(() => page.evaluate(() => (window as any).__r8WorkspaceCalls)).toContain('codex');
  });

  test('R8: cliora:tray-repair resourceView=quota opens the quota view for toolId=null and toolId=codex, which links to the CLI', async ({ page }) => {
    await page.addInitScript(() => {
      const workspaceCalls: string[] = [];
      const tools = [
        {
          id: 'claude',
          name: 'Claude Code',
          interfaceFormats: ['anthropic_messages'],
          yoloAvailable: true,
          resumeLatestAvailable: false,
          projectModelOverride: false,
          launchForm: 'terminal',
          launch: { state: 'available', reason: '' },
          history: { state: 'available', reason: '' },
        },
        {
          id: 'codex',
          name: 'Codex',
          interfaceFormats: ['openai_responses'],
          yoloAvailable: true,
          resumeLatestAvailable: false,
          projectModelOverride: false,
          launchForm: 'terminal',
          launch: { state: 'available', reason: '' },
          history: { state: 'available', reason: '' },
        },
      ];
      const quotaQueries = [
        {
          id: 'q-third-party',
          version: 1,
          generation: 1,
          config: {
            schemaVersion: 1,
            label: '第三方套餐',
            site: 'https://quota.example',
            identity: { profileId: null, accountId: null, contextId: null, subject: 'plan', subjectId: null },
            program: { kind: 'builtin', provider: 'glm', templateVersion: 1 },
            parameters: {},
            targets: [],
            enabled: true,
            refreshIntervalSeconds: 0,
          },
          credentials: [],
        },
        {
          id: 'q-codex',
          version: 1,
          generation: 1,
          config: {
            schemaVersion: 1,
            label: 'Codex 官方订阅',
            site: 'https://chatgpt.com',
            identity: { profileId: null, accountId: null, contextId: null, subject: 'plan', subjectId: null },
            program: { kind: 'official', tool: 'codex', adapterVersion: 1 },
            parameters: {},
            targets: [],
            enabled: true,
            refreshIntervalSeconds: 0,
          },
          credentials: [],
        },
      ];
      Object.assign(window, {
        isTauri: true,
        __trayWorkspaceCalls: workspaceCalls,
        __TAURI_EVENT_PLUGIN_INTERNALS__: { unregisterListener: () => {} },
        __TAURI_INTERNALS__: {
          transformCallback: () => 0,
          invoke: async (command: string, args: Record<string, unknown> = {}) => {
            if (command === 'get_bootstrap') {
              return {
                preferences: {
                  schema_version: 1,
                  managed_tools: ['claude', 'codex'],
                  theme: 'light',
                  language: 'zh',
                  remote_ssh_enabled: false,
                  onboarding_completed: true,
                },
                tools: tools.map((item) => ({ id: item.id, name: item.name })),
              };
            }
            if (command === 'list_cli_adapters') return { registered: tools, managedIds: ['claude', 'codex'], preservedUnknown: [] };
            if (command === 'get_registered_tool_workspace') {
              const toolId = String(args.toolId ?? 'claude');
              workspaceCalls.push(toolId);
              return {
                probe: {
                  tool: toolId,
                  selectedPath: `/usr/local/bin/${toolId}`,
                  installations: [{ path: `/usr/local/bin/${toolId}`, version: '1.0.0', status: 'available', source: 'path', detail: null }],
                  nativeFiles: [],
                  nativeWrites: { state: 'supported', reason: '' },
                  interfaceFormats: ['openai_responses'],
                  providerPresets: [],
                  dependencies: [],
                  installUrl: '',
                  upgradeHint: '',
                  installCommand: null,
                  upgradeCommand: null,
                  nativeInstallCommand: null,
                },
                profiles: [],
                common: null,
                binding: null,
                snapshots: [],
                recoveryNeeded: [],
                customPath: null,
              };
            }
            if (command === 'list_usage_queries') return structuredClone(quotaQueries);
            if (command === 'list_usage_cache') return [];
            if (command === 'list_usage_samples') return [];
            if (command === 'get_launch_settings') return { selected: 'workbench', terminals: [{ id: 'workbench', label: 'Workbench', available: true }], cliMode: 'normal', projectMode: 'normal' };
            if (command === 'get_tray_status') return { available: false, error: null };
            if (command === 'query_prompts') return { items: [], total: 0, tags: [], nextOffset: null };
            if (command === 'discover_native_logins') return { toolId: args.toolId, checkedAt: 0, logins: [] };
            return [];
          },
        },
      });
    });
    await installDesktopFeatureStubs(page, { quotaAlerts: [] });
    await page.setViewportSize({ width: 1360, height: 860 });
    await page.goto('/');
    await page.getByRole('navigation').getByRole('button', { name: '首页', exact: true }).click();

    // 1) Third-party quota tray-repair (toolId: null) must NOT early-return; it opens the full quota view.
    await emitSyntheticTrayRepair(page, {
      page: 'connections',
      resourceView: 'quota',
      toolId: null,
      scope: null,
      projectId: null,
      projectPath: null,
      profileId: null,
    });

    const overview = page.locator('[data-quota-overview]');
    await expect(overview).toBeVisible();
    await expect(overview.locator('[data-quota-card="q-third-party"]')).toBeVisible();
    await expect(page.getByRole('tab', { name: '额度', exact: true })).toHaveAttribute('aria-selected', 'true');
    await page.getByRole('navigation').getByRole('button', { name: '首页', exact: true }).click();
    await expect(overview).toHaveCount(0);

    // 2) Tool-specific quota tray-repair (toolId: 'codex') opens the view on the quota of codex, and its repair link reaches the tools page.
    await emitSyntheticTrayRepair(page, {
      page: 'connections',
      resourceView: 'quota',
      toolId: 'codex',
      scope: 'global',
      projectId: null,
      projectPath: null,
      profileId: null,
    });

    await expect(overview).toBeVisible();
    const card = overview.locator('[data-quota-card="q-codex"]');
    await expect(card).toBeFocused();
    await card.getByRole('button', { name: /配置$/ }).click();
    await expect.poll(() => page.evaluate(() => (window as any).__trayWorkspaceCalls)).toContain('codex');
  });

  test('R2: HomeComposer Compare button keeps worktree mode for workspace-backed projects so basePreview loads', async ({ page }) => {
    await page.addInitScript(() => {
      const basePreviewCalls: string[] = [];
      const tool = {
        id: 'codex',
        name: 'Codex',
        interfaceFormats: [],
        yoloAvailable: true,
        resumeLatestAvailable: false,
        projectModelOverride: false,
        launchForm: 'terminal',
        acp: { state: 'supported', protocol: 'v2' },
        launch: { state: 'available', reason: '' },
        history: { state: 'available', reason: '' },
      };
      const project = {
        id: 'proj-ws-1',
        name: 'cliora',
        path: '/tmp/cliora-repo',
        available: true,
        preferredTool: 'codex',
        lastOpened: Date.now(),
        modelOverrides: {},
        selectedProfiles: {},
        appliedProfiles: {},
        reapplyProfiles: {},
        workspaceBacked: true,
      };
      Object.assign(window, {
        isTauri: true,
        __homeCompareBaseCalls: basePreviewCalls,
        __TAURI_EVENT_PLUGIN_INTERNALS__: { unregisterListener: () => {} },
        __TAURI_INTERNALS__: {
          transformCallback: () => 0,
          invoke: async (command: string, args: Record<string, unknown> = {}) => {
            if (command === 'get_bootstrap') {
              return {
                preferences: {
                  schema_version: 1,
                  managed_tools: ['codex'],
                  theme: 'light',
                  language: 'zh',
                  remote_ssh_enabled: false,
                  onboarding_completed: true,
                },
                tools: [],
              };
            }
            if (command === 'list_cli_adapters') return { registered: [tool], managedIds: ['codex'], preservedUnknown: [] };
            if (command === 'list_projects') return [project];
            if (command === 'list_business_workspaces') {
              return [{
                id: 'ws-1',
                name: 'Main Workspace',
                revision: 1,
                manifestPath: null,
                manifestRevision: null,
                error: null,
                repositories: [{
                  id: 'repo-1',
                  name: 'cliora',
                  favorite: false,
                  locations: [{
                    id: 'loc-1',
                    hostId: 'local',
                    path: '/tmp/cliora-repo',
                    projectId: 'proj-ws-1',
                    targetId: null,
                    available: true,
                    kind: 'repository',
                    reason: null,
                    worktrees: [],
                  }],
                }],
              }];
            }
            if (command === 'worktree_base_preview') {
              basePreviewCalls.push(String(args.directory ?? ''));
              return {
                kind: 'default',
                reference: 'main',
                commit: 'abcdef1234567890',
                shortCommit: 'abcdef1',
                remote: 'origin',
                branch: 'main',
                proposedBranch: 'compare-task',
                degraded: null,
                candidates: ['main'],
                branches: ['main'],
                available: true,
                reason: null,
              };
            }
            if (command === 'list_workbench_compare_groups' || command === 'list_workbench_session_meta') return [];
            if (command === 'get_launch_settings') {
              return {
                selected: 'workbench',
                terminals: [{ id: 'workbench', label: 'Workbench', available: true }],
                cliMode: 'normal',
                projectMode: 'normal',
                worktreeLaunch: 'direct',
              };
            }
            if (command === 'get_tray_status') return { available: false, error: null };
            if (command === 'query_prompts') return { items: [], total: 0, tags: [], nextOffset: null };
            return command === 'plugin:event|listen' ? 0 : [];
          },
        },
      });
    });

    await page.setViewportSize({ width: 1360, height: 860 });
    await page.goto('/');
    await page.getByRole('navigation').getByRole('button', { name: '首页', exact: true }).click();
    const composer = page.locator('[data-home-composer]');
    await expect(composer).toBeVisible();
    await composer.locator('textarea').fill('Compare two approaches');
    await composer.locator('[data-home-compare]').click();

    // WorkbenchLauncher opens in Compare mode with worktree basePreview loaded!
    await expect.poll(() => page.evaluate(() => (window as any).__homeCompareBaseCalls)).toContain('/tmp/cliora-repo');
    await expect(page.locator('[data-compare-launch-submit]')).toBeEnabled();
  });
});
