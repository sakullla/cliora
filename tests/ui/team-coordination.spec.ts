import type { Page } from '@playwright/test';
import { expect, test } from './sharedPage';
import { agentMessage, installAcpMock, openPaneMenuItem, openWorkbench, snapshot, toolItem } from './acpMock';
import { installDesktopFeatureStubs } from './fixtures';
import type { TeamDetail, TeamTaskRecord } from '../../src/types/team';

type TeamTestWindow = Window & {
  __featureStubState: { teamCalls: string[]; teams: Map<string, TeamDetail> };
  __emitFeatureEvent: (name: string, data: unknown) => void;
};

function sampleTeam(id = 'search'): TeamDetail {
  const team = {
    id, name: id === 'search' ? '检索与索引' : '另一支团队', goal: 'Keep Chinese search and indexing responsive during export.',
    status: 'active', projectId: null, workspaceDir: '/workspace/project', maxConcurrency: 3,
    maxAutoRounds: 6, maxGateRetries: 2, costBudgetUsd: 10, autoWakeCount: 8,
    mailboxCount: 30, retryCount: 1, estimatedCostUsd: 0.125, pauseReason: null,
    config: { maxTotalWakes: 16 }, createdAt: 1, updatedAt: 1,
  } as const;
  const members = ['Planner', 'Worker'].map((name, index) => ({
    id: id + '-' + index, teamId: id, name, role: name, rolePrompt: '', isLead: !index,
    toolId: 'codex', launchMode: index ? 'terminal' as const : 'acp' as const, model: null,
    permissionProfile: 'workspace_safe', sessionId: null, worktreePath: index ? '/workspace/' + 'index-'.repeat(30) : null,
    sharedDirectory: !index, status: 'idle' as const, transportMode: index ? 'cli_fallback' as const : 'mcp' as const,
    autoWakeCount: index ? 0 : 8, tokensUsed: index ? 0 : 20, estimatedCostUsd: index ? 0 : 0.125,
    mailboxWakes: index ? 0 : 2, mailboxDeliveries: index ? 0 : 9, wakePromptBytes: index ? 0 : 6144,
    messagesSent: index ? 10 : 20, gateFailures: index ? 1 : 0, lastActiveAt: null, createdAt: 1, updatedAt: 1,
  }));
  const tasks = Array.from({ length: 57 }, (_, n): TeamTaskRecord => ({
    id: id + '-task-' + String(n).padStart(2, '0'), teamId: id,
    title: n === 0 ? 'Implement search queries' : n === 1 ? 'Review result ordering' : 'Index shard ' + n,
    goal: n === 0 ? 'Confirm ordering when the same file matches twice.' : '',
    assignedMemberId: n === 0 ? members[1].id : null, claimedByMemberId: null, ownedPaths: ['src/search/' + n + '.ts'],
    status: n === 0 ? 'ready' : n === 1 ? 'blocked' : 'completed', priority: 0,
    dependsOn: n === 0 ? [id + '-task-56'] : n === 1 ? [id + '-task-00'] : [],
    verificationGate: n === 0 ? { kind: 'reviewer', reviewerMemberId: members[0].id, instructions: 'Check sorting' } : null,
    acceptanceCriteria: ['Stable ordering', '中文关键词'], upstreamSummary: !n ? 'Built index shard 56' : '',
    executionRoot: n > 1 ? '/workspace/shard-' + n : null, resultSummary: n > 1 ? 'Indexed successfully' : '',
    lastGateDiagnostic: null, statusReason: null, autoRounds: 0, gateRetries: 0, maxRetries: 2,
    createdAt: n, updatedAt: n, startedAt: null, completedAt: n > 1 ? n : null,
  }));
  const mailbox = Array.from({ length: 30 }, (_, n) => ({
    id: 'mail-' + n, teamId: id, fromMemberId: members[0].id, toMemberId: members[1].id, taskId: tasks[n].id,
    kind: 'direct' as const, subject: 'Record ' + n, body: 'Check results for ' + tasks[n].title,
    deliveryState: 'deferred' as const, readAt: null, createdAt: 1782000000000 + n,
  }));
  return {
    team, members, tasks, mailbox, activeLeases: [],
    metrics: {
      autoWakeCount: 8, mailboxCount: mailbox.length, retryCount: 1, totalTokens: 20, estimatedCostUsd: 0.125,
      totalTasks: tasks.length, readyTasks: 1, blockedTasks: 1, activeTasks: 0, waitingHumanTasks: 0,
      completedTasks: tasks.length - 2, failedTasks: 0, activeLeases: 0,
    },
  };
}

async function prepare(page: Page, teams: TeamDetail[], width = 1360) {
  await installAcpMock(page, {
    theme: width <= 720 ? 'dark' : 'light',
    conversations: [snapshot({ id: 'conversation', info: { title: '检索', updatedAt: null, usage: null }, timeline: [agentMessage('m1', 'Ready')] })],
  });
  await installDesktopFeatureStubs(page, { agentTeamsEnabled: true, teams });
  await page.setViewportSize({ width, height: 850 });
  await openWorkbench(page);
  if (teams.length) {
    if (width <= 760) await openPaneMenuItem(page, '团队总览台 (Mission Control)');
    else await page.locator('[data-workbench-team-trigger]').click();
    await expect(page.locator('[data-team-metrics]')).toBeVisible();
  }
}

async function checkLayout(page: Page, name: string) {
  const dialog = page.locator('[data-stage-page]:visible');
  await expect(dialog).toBeVisible();
  if (process.env.CLIORA_TEAM_CAPTURE) {
    await page.screenshot({ animations: 'disabled', path: process.env.CLIORA_TEAM_CAPTURE + '/' + name + '.png' });
  }
  const overflow = await dialog.evaluate((element) => {
    return Array.from(element.querySelectorAll<HTMLElement>(
      '[data-stage-body], [data-team-mission-control], [data-team-tasks-panel], [data-team-members-panel], [data-team-mailbox-panel], [data-team-launch-dialog], [data-team-limits]',
    )).map((node) => node.scrollWidth - node.clientWidth);
  });
  expect(Math.max(...overflow)).toBeLessThanOrEqual(1);
}

// Opt in to the full matrix. Keep this separate from the regular functional checks.
const scanFolder = process.env.CLIORA_TEAM_LAYOUT_SCAN;
if (scanFolder) for (const language of ['zh', 'en']) for (const theme of ['light', 'dark'] as const) {
  for (const density of ['compact', 'standard', 'relaxed']) {
    const variant = [language, theme, density].join('-');
    test('team layout scan ' + variant, async ({ page }) => {
      test.setTimeout(120_000);
      const team = sampleTeam();
      team.team.config.leadOnlyPlanning = true;
      team.members[0].reportedInputTokens = 123456789;
      team.members[0].reportedOutputTokens = 9876543;
      team.members[0].reportedTurns = 2345;
      await page.addInitScript(({ language, density }) => {
        localStorage.setItem('cliora:language', language);
        localStorage.setItem('cliora:interface-density', density);
      }, { language, density });
      await installAcpMock(page, { theme, conversations: [snapshot({ id: 'scan', timeline: [agentMessage('m', 'Ready')] })] });
      await installDesktopFeatureStubs(page, { agentTeamsEnabled: true, teams: [team] });
      await page.setViewportSize({ width: 1360, height: 900 });
      await page.goto('/');
      const nav = page.getByRole('navigation', { name: language === 'en' ? 'Pages' : '页面' });
      await nav.getByRole('button', { name: language === 'en' ? 'Workbench' : '工作台', exact: true }).click();
      await expect(page.locator('html')).toHaveAttribute('data-density', density);
      await expect(page.locator('html')).toHaveAttribute('data-theme', theme);
      await page.locator('[data-workbench-team-trigger]').click();
      const board = page.locator('[data-team-mission-control]');
      const dialog = page.locator('[data-stage-page]:visible');
      const issues: string[] = [];
      const scan = async (view: string) => {
        for (const [width, height] of [[720, 640], [760, 640], [761, 760], [900, 800], [1360, 900], [1920, 1080], [2560, 1440]]) {
          await page.setViewportSize({ width, height });
          const errors = await dialog.evaluate(async (root) => {
            await document.fonts.ready;
            await new Promise(requestAnimationFrame);
            const box = root.getBoundingClientRect();
            const out = [];
            if (box.left < -1 || box.right > innerWidth + 1 || box.top < -1 || box.bottom > innerHeight + 1) out.push('dialog');
            for (const el of root.querySelectorAll<HTMLElement>(
              '[data-stage-body], [data-stage-page] > footer, [data-team-mission-control], [data-team-launch-dialog], section, [data-team-limits], [data-team-inline-task-form]',
            )) {
              if (el.scrollWidth > el.clientWidth + 1) out.push(el.className + ' overflows by ' + (el.scrollWidth - el.clientWidth));
            }
            for (const el of root.querySelectorAll<HTMLElement>('button, input, textarea, [role="radio"]')) {
              const rect = el.getBoundingClientRect();
              if (!rect.width || !rect.height) continue;
              if (rect.left < box.left - 1 || rect.right > box.right + 1) out.push(el.outerHTML.slice(0, 90));
            }
            return out;
          });
          if (errors.length) issues.push(view + '-' + width + ' ' + errors.join(', '));
          if (errors.length || width === 720 || width === 1360) {
            await page.screenshot({ animations: 'disabled', path: [scanFolder, variant, view + '-' + width + '.png'].join('/') });
          }
        }
      };
      await expect(board.locator('[data-team-task-card]')).toHaveCount(24);
      await scan('tasks');
      await board.locator('[data-team-edit-limits]').click();
      await expect(board.locator('[data-team-limits]')).toBeVisible();
      await scan('limits');
      await board.locator('[data-team-limits] button').first().click();
      await board.locator('[data-team-toggle-add-task]').click();
      await expect(board.locator('[data-team-inline-task-form]')).toBeVisible();
      await scan('editor');
      await board.getByRole('radio', { name: /成员|Members/ }).click();
      await board.locator('[data-team-terminal-help] summary').click();
      await scan('members');
      await board.getByRole('radio', { name: /Mailbox/ }).click();
      await expect(board.locator('[data-team-mail-item]')).toHaveCount(24);
      await scan('mail');
      await page.locator('[data-team-open-create]').click();
      await page.locator('[data-team-add-task]').click();
      await expect(page.locator('[data-team-task-draft]')).toBeVisible();
      await scan('launch');
      expect(issues).toEqual([]);
    });
  }
}

test('team and global inbox share safe one-time answers and recover failed submissions without switching sessions', async ({ page }) => {
  const team = sampleTeam();
  team.members[0].sessionId = 'approval-bg';
  const allow = { optionId: 'yes', name: 'Allow once', kind: 'allow_once' };
  const deny = { optionId: 'no', name: 'Deny once', kind: 'reject_once' };
  function approval(requestId: string, options: typeof allow[], rawInput = 'npm test', userQuestion = false) {
    return toolItem(requestId, {
      title: 'Check ' + requestId, toolKind: 'execute', rawInput,
      permission: { requestId, turnId: 'turn-1', options, userQuestion },
    });
  }
  const pending = ['deny-only', 'approve-bad', 'sensitive', 'ambiguous', 'ask'];
  await installAcpMock(page, {
    holdPermission: true, failPermissionRequests: { 'approve-bad': 'Blocked by host' },
    conversations: [
      snapshot({ id: 'active', timeline: [agentMessage('m1', 'Current conversation')] }),
      snapshot({ id: 'approval-bg', state: 'waiting_permission', pending, timeline: [
        approval('deny-only', [deny]), approval('approve-bad', [allow]),
        approval('sensitive', [allow, deny], 'read_secret hidden-canary'),
        approval('ambiguous', [allow, { ...deny, optionId: allow.optionId }]), approval('ask', [allow], 'choose', true),
      ] }),
    ],
  });
  await installDesktopFeatureStubs(page, { agentTeamsEnabled: true, teams: [team] });
  await openWorkbench(page);
  await expect(page.getByRole('log')).toContainText('Current conversation');
  await page.locator('[data-workbench-team-trigger]').click();
  await page.getByRole('radio', { name: /待审批/ }).click();
  const panel = page.locator('[data-team-approvals-panel]');
  await expect(panel.locator('[data-team-approval]')).toHaveCount(5);
  await expect(panel.locator('[data-team-decision]')).toHaveCount(2);
  await expect(panel.locator('[data-team-jump-only]')).toHaveCount(3);
  await expect(panel).not.toContainText('hidden-canary');
  const denyButton = panel.locator('[data-team-approval="deny-only"] [data-team-decision="deny"]');
  const approveButton = panel.locator('[data-team-approval="approve-bad"] [data-team-decision="approve"]');
  await denyButton.click();
  await expect(denyButton).toBeDisabled();
  await expect(approveButton).toBeDisabled();
  type PermissionWindow = Window & {
    __acpReleasePermission(): void;
    __acpTest: { answers: string[][]; failPermissionRequests: Record<string, string> };
  };
  await page.evaluate(() => (window as PermissionWindow).__acpReleasePermission());
  await expect(denyButton).toHaveCount(0);
  await approveButton.click();
  await expect(page.locator('[data-team-error]')).toBeVisible();
  await expect(approveButton).toBeEnabled();
  await page.evaluate(() => { delete (window as PermissionWindow).__acpTest.failPermissionRequests['approve-bad']; });
  await page.keyboard.press('Escape');
  await page.locator('[data-inbox-trigger]').first().click();
  const inbox = page.locator('[data-global-inbox]');
  await expect(inbox.locator('[data-inbox-request]')).toHaveCount(4);
  await expect(inbox.locator('[data-inbox-request="deny-only"]')).toHaveCount(0);
  await inbox.locator('[data-inbox-inline-approve]').click();
  await expect(inbox.locator('[data-inbox-request]')).toHaveCount(3);
  await expect(inbox.locator('[data-inbox-request="sensitive"] [data-inbox-open]')).toBeFocused();
  await expect(inbox).not.toContainText('hidden-canary');
  await expect(page.getByRole('log')).toContainText('Current conversation');
  expect(await page.evaluate(() => (window as PermissionWindow).__acpTest.answers)).toEqual([
    ['approval-bg', 'deny-only', 'no'], ['approval-bg', 'approve-bad', 'yes'], ['approval-bg', 'approve-bad', 'yes'],
  ]);
});

test('long team history pages, filters, linked results and mailbox references stay usable at 720px', async ({ page }) => {
  await prepare(page, [sampleTeam()], 720);
  const board = page.locator('[data-team-mission-control]');
  const cards = board.locator('[data-team-task-card]');
  await expect(cards).toHaveCount(24);
  await expect(board.locator('[data-team-metrics]')).toContainText('55/57');
  await expect(board.locator('[data-team-metrics]')).toContainText('6.0 KiB');
  await expect(board.locator('[data-team-metrics]')).toContainText('投递 9 封');
  await checkLayout(page, 'tasks-720');
  await page.locator('[data-team-next]').click();
  await expect(cards.first()).toContainText('Index shard 24');
  await page.locator('[data-team-next]').click();
  await expect(cards).toHaveCount(9);
  await board.locator('[data-team-search]').fill('search/0.ts');
  await expect(cards).toHaveCount(1);
  await cards.locator('summary').click();
  await expect(cards).toContainText('Built index shard 56');
  await cards.locator('[data-team-dep]').click();
  await expect(cards.first()).toContainText('Index shard 56');
  await board.locator('[data-team-search]').clear();
  await expect(cards).toHaveCount(24);
  const picker = board.locator('[data-team-task-picker]');
  await picker.getByText('按前置任务筛选').click();
  await picker.getByRole('searchbox').fill('shard 56');
  await picker.getByRole('button', { name: /Index shard 56/ }).click();
  await expect(cards).toHaveCount(1);
  await expect(cards).toContainText('Implement search');
  await board.getByRole('radio', { name: /成员/ }).click();
  await board.locator('[data-team-terminal-help] summary').click();
  await expect(board.locator('[data-team-terminal-help]')).toContainText('CLIORA_TEAM_HELPER');
  await expect(board.locator('[data-team-terminal-help]')).not.toContainText('CLIORA_TEAM_TOKEN');
  await checkLayout(page, 'members-720');
  await board.getByRole('radio', { name: /Mailbox/ }).click();
  await expect(board.locator('[data-team-mail-item]')).toHaveCount(24);
  await checkLayout(page, 'mail-720');
  await page.locator('[data-team-next]').click();
  await expect(board.locator('[data-team-mail-item]')).toHaveCount(6);
  await board.locator('[data-team-mail-item="mail-0"]').getByRole('button').click();
  await expect(cards).toHaveCount(1);
  await expect(cards).toContainText('Implement search queries');
});

test('a task draft survives checking mail and keeps its dependencies on a short screen', async ({ page }) => {
  await prepare(page, [sampleTeam()], 720);
  await page.setViewportSize({ width: 720, height: 640 });
  const board = page.locator('[data-team-mission-control]');
  await board.locator('[data-team-toggle-add-task]').click();
  const editor = board.locator('[data-team-inline-task-form]');
  const title = editor.getByRole('textbox', { name: '任务标题' });
  await expect.soft(title).toBeFocused({ timeout: 1000 });
  await title.fill('Draft 31');
  await editor.locator('[data-team-task-goal]').fill('Keep the cross-page reference');
  const picker = editor.locator('[data-team-task-picker]');
  await picker.getByRole('button').first().click();
  await picker.getByRole('button', { name: /Index shard 56/ }).click();
  await board.getByRole('radio', { name: /Mailbox/ }).click();
  await expect(board.locator('[data-team-mail-item]')).toHaveCount(24);
  await page.keyboard.press('ControlOrMeta+Enter');
  await board.getByRole('radio', { name: /DAG/ }).click();
  await expect(title).toHaveValue('Draft 31');
  await expect(title).toBeInViewport({ ratio: 1 });
  await expect(editor.locator('[data-team-task-goal]')).toHaveValue('Keep the cross-page reference');
  await expect(picker).toContainText('Index shard 56');
  await expect(board.locator('[data-team-metrics]')).toContainText('55/57');
  await editor.locator('[data-team-submit-task]').click();
  await expect(board.locator('[data-team-metrics]')).toContainText('55/58');
  await expect(editor).toHaveCount(0);
});

test('usage bursts update the open board without loading any snapshots and limits survive an explicit resume', async ({ page }) => {
  await prepare(page, [sampleTeam()]);
  const board = page.locator('[data-team-mission-control]');
  await expect(board.locator('[data-team-tokens]')).toHaveText('20');
  await page.evaluate(() => {
    const win = window as unknown as TeamTestWindow;
    const { teams, teamCalls } = win.__featureStubState;
    teamCalls.length = 0;
    const detail = teams.get('search')!;
    for (const n of [...Array.from({ length: 80 }, (_, i) => i), 79, 4]) {
      const usage = {
        memberId: 'search-0', tokensUsed: 21 + n, estimatedCostUsd: 0.13, teamCostUsd: 0.13,
        reportedTurns: 1 + n, reportedInputTokens: n + 200, reportedOutputTokens: n === 79 ? 0 : null,
      };
      win.__emitFeatureEvent('cliora:team-updated', { teamId: 'search', usage });
    }
    detail.members[0].tokensUsed = 100;
    Object.assign(detail.members[0], { reportedTurns: 80, reportedInputTokens: 279, reportedOutputTokens: 0 });
    detail.members[0].estimatedCostUsd = 0.13;
    detail.team.estimatedCostUsd = 0.13;
  });
  await expect(board.locator('[data-team-tokens]')).toHaveText('100');
  await expect(board.locator('[data-team-reported]')).toContainText('80 轮');
  await expect(board.locator('[data-team-reported]')).toContainText('输入 279 · 输出 0');
  await expect(board.locator('[data-team-cost]')).toContainText('$0.13');
  await checkLayout(page, 'tasks-1360');
  await board.locator('[data-team-edit-limits]').click();
  const limit = board.locator('[data-team-limit="maxTotalWakes"]');
  await expect(limit).toHaveValue('16');
  await limit.fill('0');
  await expect(board.locator('[data-team-save-limits]')).toBeDisabled();
  await limit.fill('8');
  await checkLayout(page, 'limits-1360');
  await expect.poll(() => page.evaluate(() => (window as unknown as TeamTestWindow).__featureStubState.teamCalls)).toEqual([]);
  await board.locator('[data-team-save-limits]').click();
  await expect(board.locator('[data-team-status="waiting_human"]')).toBeVisible();
  await expect(board.locator('[data-team-resume]')).toBeDisabled();
  await board.locator('[data-team-edit-limits]').click();
  await limit.fill('12');
  await board.locator('[data-team-save-limits]').click();
  await expect(board.locator('[data-team-wakes]')).toHaveText('8 / 12');
  await expect(board.locator('[data-team-status="waiting_human"]')).toBeVisible();
  await board.locator('[data-team-resume]').click();
  await expect(board.locator('[data-team-status="active"]')).toBeVisible();
  await expect(board.locator('[data-team-wakes]')).toHaveText('8 / 12');
  await page.evaluate(() => {
    const win = window as unknown as TeamTestWindow;
    win.__featureStubState.teamCalls.length = 0;
    win.__featureStubState.teams.get('search')!.team.autoWakeCount = 9;
    for (let i = 0; i < 60; i++) win.__emitFeatureEvent('cliora:team-updated', { teamId: 'search' });
  });
  await expect(board.locator('[data-team-wakes]')).toHaveText('9 / 12');
  const calls = await page.evaluate(() => (window as unknown as TeamTestWindow).__featureStubState.teamCalls);
  expect(calls.filter((command) => command === 'team_get_board')).toHaveLength(1);
  expect(calls.filter((command) => command === 'team_list').length).toBeLessThanOrEqual(1);
  expect(calls).not.toContain('team_get_detail');
});

test('team creation keeps dependency keys, quoted argv and distinct acceptance lines when tasks change', async ({ page }) => {
  await prepare(page, [], 720);
  await openPaneMenuItem(page, '创建自主 Agent Team');
  const form = page.locator('[data-team-launch-dialog]');
  await form.locator('[data-team-name-input]').fill('Gate team');
  await form.locator('[data-team-goal-input]').fill('Verify command quoting');
  await form.locator('[data-team-workspace-input]').fill('/workspace/project');
  await checkLayout(page, 'launch-720');
  await form.locator('[data-team-limit="maxTotalWakes"]').fill('30');
  await expect(form.locator('[data-team-lead-only]')).not.toBeChecked();
  await form.locator('[data-team-lead-only]').check();
  for (let i = 0; i < 3; i++) await form.locator('[data-team-add-task]').click();
  const tasks = form.locator('[data-team-task-draft]');
  await tasks.nth(0).getByRole('textbox', { name: '任务标题' }).fill('First');
  await tasks.nth(2).getByRole('textbox', { name: '任务标题' }).fill('Third');
  await tasks.nth(2).getByRole('button', { name: /^t1/ }).click();
  await tasks.nth(1).getByRole('button', { name: '移除任务' }).click();
  await form.locator('[data-team-add-task]').click();
  const fourth = tasks.nth(2);
  await expect(fourth).toContainText('t4');
  await fourth.getByRole('textbox', { name: '任务标题' }).fill('Fourth');
  await fourth.getByRole('button', { name: /^t3/ }).click();
  await fourth.locator('[data-team-task-goal]').fill('Run the tests once.');
  await fourth.locator('[data-team-task-acceptance]').fill('Case A, case B\nCase C');
  await fourth.getByRole('radio', { name: 'Reviewer 门禁' }).click();
  const reviewNotes = fourth.locator('[data-team-task-gate-instructions]');
  await reviewNotes.fill('🟢'.repeat(1025));
  await expect(fourth.locator('[data-team-task-error]')).toContainText('复核说明');
  await expect(page.locator('[data-team-create-submit]')).toBeDisabled();
  await reviewNotes.fill('🟢'.repeat(1024));
  await expect(fourth.locator('[data-team-task-error]')).toHaveCount(0);
  await fourth.getByRole('radio', { name: '命令门禁' }).click();
  await expect(page.locator('[data-team-create-submit]')).toBeDisabled();
  const cmd = fourth.locator('[data-team-task-gate-cmd]');
  await cmd.fill('node "a b.js');
  await expect(fourth.locator('[data-team-task-error]')).toBeVisible();
  await cmd.fill('node "a b.js" --name "team test"');
  await expect(fourth.locator('[data-team-task-error]')).toHaveCount(0);
  await checkLayout(page, 'launch-gate-720');
  await page.getByRole('checkbox', { name: '创建后立即启动全部成员会话' }).uncheck();
  await page.locator('[data-team-create-submit]').click();
  const board = page.locator('[data-team-mission-control]');
  await expect(board.locator('[data-team-wakes]')).toHaveText('0 / 30');
  await expect(board.locator('[data-team-metrics]')).toContainText('仅 Lead 可新建任务');
  const created = await page.evaluate(() => [...(window as unknown as TeamTestWindow).__featureStubState.teams.values()][0]);
  expect(created.tasks).toHaveLength(3);
  expect(created.team.config.leadOnlyPlanning).toBe(true);
  expect(created.tasks[2].dependsOn).toEqual([created.tasks[1].id]);
  expect(created.tasks[1].dependsOn).toEqual([created.tasks[0].id]);
  expect(created.tasks[2].verificationGate).toMatchObject({ command: 'node', args: ['a b.js', '--name', 'team test'] });
  expect(created.tasks[2].goal).toBe('Run the tests once.');
  expect(created.tasks[2].acceptanceCriteria).toEqual(['Case A, case B', 'Case C']);
  const last = board.locator('[data-team-task-card]').filter({ hasText: 'Fourth' });
  await last.locator('[data-team-edit-task]').click();
  const editor = board.locator('[data-team-inline-task-form]');
  await expect(editor.locator('[data-team-task-gate-cmd]')).toHaveValue('node "a b.js" --name "team test"');
  await expect(editor.locator('[data-team-task-picker]')).toContainText('Third');
  await editor.locator('[data-team-task-goal]').fill('Recheck against saved metadata.');
  await editor.locator('[data-team-submit-task]').click();
  await expect(last).toContainText('Recheck against saved metadata.');
});

test('switching teams isolates drafts and destructive actions require fresh confirmation', async ({ page }) => {
  const first = sampleTeam();
  Object.assign(first.tasks[0], {
    status: 'verifying', startedAt: 20, claimedByMemberId: 'search-1', resultSummary: 'Version one',
  });
  await prepare(page, [first, sampleTeam('another')]);
  const board = page.locator('[data-team-mission-control]');
  const approve = board.locator('[data-team-task-approve-gate]');
  await expect(approve).toHaveCount(1);
  await approve.click();
  const confirm = page.locator('.confirmation-dialog');
  await expect(confirm).toContainText('Implement search queries');
  await page.evaluate(() => {
    const state = (window as unknown as TeamTestWindow).__featureStubState;
    Object.assign(state.teams.get('search')!.tasks[0], { startedAt: 21, resultSummary: 'Version two' });
  });
  await confirm.getByRole('button', { name: '放行门禁' }).click();
  await expect(board.locator('[data-team-error]')).toBeVisible();
  await expect(board.locator('[data-team-task-context]').first()).toContainText('Version two');
  await expect(approve).toHaveCount(1);
  await board.getByRole('radio', { name: /Mailbox/ }).click();
  await board.locator('[data-team-mailbox-input]').fill('Do not cross teams.');
  await board.getByRole('button', { name: '切换团队' }).click();
  await page.getByRole('option', { name: /另一支团队/ }).click();
  await expect(board.locator('[data-team-task-card]').first()).toHaveAttribute('data-team-task-card', 'another-task-00');
  await board.getByRole('radio', { name: /Mailbox/ }).click();
  await expect(board.locator('[data-team-mailbox-input]')).toHaveValue('');
  await board.locator('[data-team-disband]').click();
  await expect(confirm).toContainText('另一支团队');
  await confirm.getByRole('button', { name: '取消' }).click();
  await expect(board.locator('[data-team-status="active"]')).toBeVisible();
  await board.locator('[data-team-disband]').click();
  await confirm.getByRole('button', { name: '解散团队' }).click();
  await expect(board.locator('[data-team-status="disbanded"]')).toBeVisible();
  await expect(board.locator('[data-team-mailbox-send]')).toHaveCount(0);
  await board.getByRole('radio', { name: /DAG/ }).click();
  await expect(board.locator('[data-team-toggle-add-task], [data-team-task-skip], [data-team-edit-task]')).toHaveCount(0);
  await expect(board.locator('[data-team-task-card]')).toHaveCount(24);
});

test('task board shows cross-page glob conflicts and follows the current lease', async ({ page }) => {
  const data = sampleTeam();
  const active = data.tasks[54];
  Object.assign(active, { status: 'in_progress', claimedByMemberId: data.members[0].id, ownedPaths: ['src/**/*.ts'] });
  Object.assign(data, { leaseWarnings: {
    [data.tasks[0].id]: { conflictingTaskId: active.id, existingPattern: 'src/**/*.ts', requestedPattern: 'src/' + 'long'.repeat(45) + '.ts' },
  } });
  await prepare(page, [data], 720);
  const warning = page.locator('[data-team-lease-warning]');
  await expect(warning).toContainText('src/**/*.ts');
  await checkLayout(page, 'task-conflicts-720');
  await warning.getByRole('button', { name: '查看占用任务' }).click();
  await expect(page.locator('[data-team-task-card]')).toHaveCount(1);
  await expect(page.locator('[data-team-task-card]')).toContainText(active.title);
});

test('team launch validates scope, bounds parallel starts and keeps successful sessions after one failure', async ({ page }) => {
  await prepare(page, []);
  await openPaneMenuItem(page, '创建自主 Agent Team');
  const form = page.locator('[data-team-launch-dialog]');
  await form.locator('[data-team-name-input]').fill('Local only');
  await form.locator('[data-team-workspace-input]').clear();
  const submit = page.locator('[data-team-create-submit]');
  await expect(submit).toBeDisabled();
  await form.locator('[data-team-workspace-input]').fill('/workspace/other');
  await expect(submit).toBeDisabled();
  await form.locator('[data-team-goal-input]').fill('Check dependency links');
  await form.locator('[data-team-add-member]').click();
  await form.locator('[data-team-add-member]').click();
  await form.locator('[data-team-limit="maxConcurrency"]').fill('2');
  await page.evaluate(() => {
    type Args = { memberId: string };
    const api = (window as unknown as { __TAURI_INTERNALS__: {
      invoke: (cmd: string, args: Args) => Promise<unknown>;
    } }).__TAURI_INTERNALS__;
    const invoke = api.invoke.bind(api);
    const stats = { active: 0, peak: 0, attempted: [] as string[] };
    Object.assign(window, { __teamStartStats: stats });
    const gate = Promise.withResolvers<void>();
    api.invoke = async (cmd, args) => {
      if (cmd !== 'team_launch_member') return invoke(cmd, args);
      const index = stats.attempted.push(args.memberId);
      stats.active++;
      stats.peak = Math.max(stats.peak, stats.active);
      try {
        if (index === 1) await gate.promise;
        if (index === 2) throw new Error('Member setup failed');
        if (index === 3) gate.resolve();
        return await invoke(cmd, args);
      } finally {
        stats.active--;
      }
    };
  });
  await submit.click();
  await expect(page.locator('[data-team-launch-notice]')).toContainText('Member setup failed');
  const setup = await page.evaluate(() => {
    const win = window as unknown as TeamTestWindow & { __teamStartStats: { peak: number; attempted: string[] } };
    return { ...win.__teamStartStats, detail: [...win.__featureStubState.teams.values()][0] };
  });
  expect(setup.peak).toBe(2);
  expect(new Set(setup.attempted).size).toBe(4);
  expect(setup.detail.members.find((member) => member.isLead)?.id).toBe(setup.attempted[3]);
  expect(setup.detail.team.projectId).toBeNull();
  expect(setup.detail.members.filter((member) => member.sessionId)).toHaveLength(3);
  await page.locator('[data-team-mission-control]').getByRole('radio', { name: /成员/ }).click();
  await expect(page.locator('[data-team-launch-member]')).toHaveCount(1);
  await page.locator('[data-team-launch-member]').click();
  await expect(page.locator('[data-team-launch-member]')).toHaveCount(0);
});

test('a reference-only broadcast is labelled and never becomes the default for the next handoff', async ({ page }) => {
  await prepare(page, [sampleTeam()], 720);
  const board = page.locator('[data-team-mission-control]');
  await board.getByRole('radio', { name: /Mailbox/ }).click();
  const inboxOnly = board.locator('[data-team-inbox-only]');
  await expect(inboxOnly).not.toBeChecked();
  await inboxOnly.check();
  await board.locator('[data-team-mailbox-input]').fill('Reference notes');
  await board.locator('[data-team-mailbox-send]').click();
  await expect(board.locator('[data-team-mail-item]').filter({ hasText: 'Reference notes' })).toContainText('仅入箱');
  await expect(inboxOnly).not.toBeChecked();
  await board.locator('[data-team-mailbox-input]').fill('Action requested');
  await board.locator('[data-team-mailbox-send]').click();
  await expect(board.locator('[data-team-mail-item]').filter({ hasText: 'Action requested' })).toContainText('已投递');
});

test('the first board snapshot follows subscription and still loads if the event host rejects it', async ({ page }) => {
  await prepare(page, [sampleTeam()]);
  const board = page.locator('[data-team-mission-control]');
  const trigger = page.locator('[data-workbench-team-trigger]');
  await page.keyboard.press('Escape');
  await expect(board).toHaveCount(0);
  type ListenWindow = TeamTestWindow & {
    __TAURI_INTERNALS__: { invoke: (cmd: string, args?: { event?: string }) => Promise<unknown> };
    __listenAttempts: number;
    __releaseSubscription: () => void;
  };
  await page.evaluate(() => {
    const win = window as unknown as ListenWindow;
    const api = win.__TAURI_INTERNALS__;
    const invoke = api.invoke.bind(api);
    const gate = Promise.withResolvers<void>();
    win.__listenAttempts = 0;
    win.__releaseSubscription = gate.resolve;
    win.__featureStubState.teamCalls.length = 0;
    api.invoke = async (cmd, args) => {
      if (cmd === 'plugin:event|listen' && args?.event === 'cliora:team-updated') {
        if (++win.__listenAttempts > 1) throw new Error('Events unavailable');
        await gate.promise;
      }
      return invoke(cmd, args);
    };
  });
  await trigger.click();
  await expect.poll(() => page.evaluate(() => (window as unknown as ListenWindow).__listenAttempts)).toBe(1);
  const reads = await page.evaluate(() => {
    const win = window as unknown as ListenWindow;
    const { teamCalls, teams } = win.__featureStubState;
    const beforeListen = teamCalls.filter((cmd) => cmd === 'team_get_board').length;
    teams.get('search')!.members[0].tokensUsed = 63;
    win.__releaseSubscription();
    return beforeListen;
  });
  expect(reads).toBe(0);
  await expect(board.locator('[data-team-tokens]')).toHaveText('63');
  await page.keyboard.press('Escape');
  await expect(board).toHaveCount(0);
  await trigger.click();
  await expect(board.locator('[data-team-tokens]')).toHaveText('63');
  expect(await page.evaluate(() => (window as unknown as ListenWindow).__listenAttempts)).toBe(2);
});
