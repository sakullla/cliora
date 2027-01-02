import type { Locator, Page } from '@playwright/test';
import { expect, test } from './sharedPage';
import { agentMessage, installAcpMock, openPaneMenuItem, openWorkbench, snapshot, toolItem } from './acpMock';
import { installDesktopFeatureStubs, openOptional } from './fixtures';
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

async function prepare(
  page: Page,
  teams: TeamDetail[],
  width = 1360,
  sessions: Array<Record<string, unknown>> = [],
) {
  await installAcpMock(page, {
    theme: width <= 720 ? 'dark' : 'light',
    conversations: [snapshot({ id: 'conversation', info: { title: '检索', updatedAt: null, usage: null }, timeline: [agentMessage('m1', 'Ready')] })],
    sessions,
  });
  await installDesktopFeatureStubs(page, { agentTeamsEnabled: true, teams });
  await page.setViewportSize({ width, height: 850 });
  await openWorkbench(page);
  if (teams.length) {
    if (width <= 760) await openPaneMenuItem(page, '团队工作区');
    else await page.locator('[data-rail-team]').first().click();
    await expect(page.locator('[data-team-progress]')).toBeVisible();
  }
}

const board = (page: Page) => page.locator('[data-team-workspace]');
const side = (page: Page) => page.locator('[data-team-side]');
const commandBar = (page: Page) => page.locator('[data-team-command-bar]');
const row = (page: Page, id: string) => page.locator(`[data-team-group] [data-team-task="${id}"]`);
const group = (page: Page, name: string) => page.locator(`[data-team-group="${name}"]`);
async function teamMenu(page: Page, item: string) {
  if (await side(page).isVisible()) await page.keyboard.press('Escape');
  await page.locator('[data-stage-page="team"]').getByRole('button', { name: '团队操作' }).click();
  await page.getByRole('menu', { name: '团队操作' }).locator(item).click();
}
async function openPanel(page: Page, name: '总览' | '看板' | '关系图' | '变更' | '动态' | '用量与上限') {
  if (name === '用量与上限') {
    await teamMenu(page, '[data-team-edit-limits]');
    return;
  }
  if (name === '动态') {
    await teamMenu(page, '[data-team-open-activity]');
    return;
  }
  if (await side(page).isVisible()) await page.keyboard.press('Escape');
  await page.locator('[data-stage-page="team"]').getByRole('radio', { name }).click();
}
async function selectCustomWorkspace(page: Page, form: Locator, dir: string) {
  await form.locator('[data-team-workspace-input]').click();
  await page.locator('[data-select-panel="true"] input').fill(dir);
  await page.locator('[data-select-panel="true"] [role="option"][data-create="true"]').click();
}
const teamCalls = (page: Page) => page.evaluate(() => (window as unknown as TeamTestWindow).__featureStubState.teamCalls.slice());

async function checkLayout(page: Page, name: string) {
  const dialog = page.locator('[data-stage-page]:visible');
  await expect(dialog).toBeVisible();
  if (process.env.CLIORA_TEAM_CAPTURE) {
    await page.screenshot({ animations: 'disabled', path: process.env.CLIORA_TEAM_CAPTURE + '/' + name + '.png' });
  }
  const overflow = await dialog.evaluate((element) => {
    return Array.from(element.querySelectorAll<HTMLElement>(
      '[data-stage-body], [data-team-workspace], [data-team-tasks-panel], [data-team-side], [data-team-side-body], [data-team-launch-dialog], [data-team-limits]',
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
      test.setTimeout(180_000);
      const team = sampleTeam();
      team.team.config.leadOnlyPlanning = true;
      Object.assign(team.team, { autoWakeCount: 15, estimatedCostUsd: 9.9 });
      team.members[0].reportedInputTokens = 123456789;
      team.members[0].reportedOutputTokens = 9876543;
      team.members[0].reportedTurns = 2345;
      const long = 'x'.repeat(40);
      Object.assign(team.members[1], { name: 'Implementation of search ' + long });
      Object.assign(team.tasks[2], { status: 'failed', assignedMemberId: 'search-1', statusReason: 'The migration check failed twice: ' + long.repeat(4), lastGateDiagnostic: 'missing column ' + long.repeat(6) });
      Object.assign(team.tasks[3], { status: 'in_progress', claimedByMemberId: 'search-0', assignedMemberId: 'search-0', startedAt: 9, title: 'A long title ' + long.repeat(5) });
      Object.assign(team.tasks[4], { status: 'waiting_human', claimedByMemberId: 'search-1', startedAt: 9, verificationGate: { kind: 'command', command: 'npm', args: ['run', 'check'] } });
      Object.assign(team, { leaseWarnings: { 'search-task-00': { conflictingTaskId: 'search-task-03', existingPattern: 'src/**/*.ts', requestedPattern: 'src/' + 'deep/'.repeat(30) + 'a.ts' } } });
      Object.assign(team.mailbox[29], { body: 'Long message. '.repeat(500) });
      await page.addInitScript(({ language, density }) => {
        localStorage.setItem('cliora:language', language);
        localStorage.setItem('cliora:interface-density', density);
      }, { language, density });
      await installAcpMock(page, { theme, conversations: [snapshot({ id: 'scan', timeline: [agentMessage('m', 'Ready')] })] });
      await installDesktopFeatureStubs(page, {
        agentTeamsEnabled: true,
        teams: [team],
        workspaceFiles: ['src/search/0.ts', 'src/search/1.ts'],
        workspaceGitChanges: {
          '/workspace/project': {
            available: true,
            branch: 'main',
            truncated: false,
            files: [{ path: 'src/search/0.ts', oldPath: null, status: 'modify', staged: false, unstaged: true, additions: 8, deletions: 2 }],
          },
          [team.members[1].worktreePath!]: {
            available: true,
            branch: 'team/worker',
            truncated: false,
            files: [{ path: 'src/search/0.ts', oldPath: null, status: 'modify', staged: false, unstaged: true, additions: 4, deletions: 1 }],
          },
        },
        workspaceGitDiffs: {
          'src/search/0.ts': {
            path: 'src/search/0.ts',
            oldPath: null,
            oldText: 'export function search(query: string) {\n  return query.trim();\n}\n',
            newText: 'export function search(query: string) {\n  return query.trim().toLowerCase();\n}\n',
            isBinary: false,
            truncated: false,
          },
        },
      });
      await page.setViewportSize({ width: 1360, height: 900 });
      await page.goto('/');
      const nav = page.getByRole('navigation', { name: language === 'en' ? 'Pages' : '页面' });
      await nav.getByRole('button', { name: language === 'en' ? 'Workbench' : '工作台', exact: true }).click();
      await expect(page.locator('html')).toHaveAttribute('data-density', density);
      await expect(page.locator('html')).toHaveAttribute('data-theme', theme);
      await page.locator('[data-rail-team]').click();
      const dialog = page.locator('[data-stage-page]:visible');
      const issues: string[] = [];
      const scan = async (view: string, prepare?: () => Promise<void>) => {
        for (const [width, height] of [[720, 640], [760, 640], [761, 760], [900, 800], [1360, 900], [1920, 1080], [2560, 1440]]) {
          await page.setViewportSize({ width, height });
          await prepare?.();
          const errors = await dialog.evaluate(async (root) => {
            await document.fonts.ready;
            await new Promise(requestAnimationFrame);
            // The side slides in.
            await Promise.all(root.getAnimations({ subtree: true }).filter((item) => Number.isFinite(item.effect?.getComputedTiming().endTime)).map((item) => item.finished.catch(() => {})));
            const box = root.getBoundingClientRect();
            const out = [];
            if (box.left < -1 || box.right > innerWidth + 1 || box.top < -1 || box.bottom > innerHeight + 1) out.push('dialog');
            for (const el of root.querySelectorAll<HTMLElement>(
              '[data-stage-body], [data-stage-page] > footer, [data-stage-page] > header, [data-team-workspace], [data-team-overview], [data-team-roster], [data-team-tasks-panel], [data-team-kanban], [data-team-changes], [data-team-activity-panel], [data-team-side], [data-team-side-body], [data-team-launch-dialog], section, li, [data-team-limits], [data-team-inline-task-form], [data-team-composer], [data-team-command-bar]',
            )) {
              if (el.closest('[data-team-changes-diff]') && el.matches('section, li')) continue;
              if (el.scrollWidth > el.clientWidth + 1) out.push(el.className + ' overflows by ' + (el.scrollWidth - el.clientWidth));
            }
            for (const el of root.querySelectorAll<HTMLElement>('button, input, textarea, [role="radio"]')) {
              const rect = el.getBoundingClientRect();
              if (!rect.width || !rect.height) continue;
              if (el.closest('[data-team-graph] > div + div')) continue;
              if (rect.left < box.left - 1 || rect.right > box.right + 1) out.push(el.outerHTML.slice(0, 90));
              // A label that breaks after every character.
              if (el.matches('button') && !el.matches('[data-team-dep]') && rect.width < 24 && rect.height > 48) out.push('vertical ' + el.outerHTML.slice(0, 90));
            }
            // The parts of one line never lie over each other (skip aria-hidden CSS Grid sizing mirrors).
            for (const line of root.querySelectorAll<HTMLElement>('[data-team-task], [data-team-member-card] > div, [data-team-composer] > div, [data-team-composer] label, [data-stage-page] > footer, [data-stage-page] > header, [data-stage-page] > header > div')) {
              const parts = [...line.children]
                .filter((el) => el.getAttribute('aria-hidden') !== 'true')
                .map((el) => el.getBoundingClientRect())
                .filter((rect) => rect.width && rect.height);
              parts.forEach((a, i) => parts.slice(i + 1).forEach((b) => {
                if (Math.min(a.right, b.right) - Math.max(a.left, b.left) > 1 && Math.min(a.bottom, b.bottom) - Math.max(a.top, b.top) > 1) out.push('overlap in ' + line.outerHTML.slice(0, 120));
              }));
            }
            return out;
          });
          if (errors.length) issues.push(view + '-' + width + ' ' + errors.join(', '));
          if (errors.length || width === 720 || width === 1360) {
            await page.screenshot({ animations: 'disabled', path: [scanFolder, variant, view + '-' + width + '.png'].join('/') });
          }
        }
      };
      const switchTo = async (tab: 'overview' | 'board' | 'graph' | 'changes') => {
        if (await side(page).isVisible()) await page.keyboard.press('Escape');
        await page.locator(`[data-team-tab="${tab}"]`).click();
      };
      const openMenu = async (itemSelector: string) => {
        if (await side(page).isVisible()) await page.keyboard.press('Escape');
        await page.locator('[data-stage-page="team"]').getByRole('button', { name: language === 'en' ? 'Team actions' : '团队操作' }).click();
        await page.locator(itemSelector).click();
      };
      await expect(page.locator('[data-team-roster]')).toBeVisible();
      await expect(page.locator('[data-team-task="search-task-02"]')).toBeVisible();
      await page.locator('[data-team-filters]').click();
      await page.locator('[data-team-finished="completed"]').click();
      await scan('overview');
      await commandBar(page).locator('[data-team-mail-options]').click();
      const words = commandBar(page).locator('[data-team-mailbox-input]');
      await scan('recipient', async () => {
        await words.fill('@' + team.members[1].name + ' @Planner ');
        await commandBar(page).locator('[data-team-mailbox-send]').click();
        await expect(commandBar(page).locator('[data-team-mail-who]')).toBeVisible();
      });
      await scan('mention', async () => {
        await words.fill('');
        await words.pressSequentially('@');
        await expect(commandBar(page).locator('[data-team-mentions]')).toBeVisible();
      });
      await words.fill('');
      await commandBar(page).locator('[data-team-mail-options]').click();
      await switchTo('board');
      await expect(page.locator('[data-team-kanban]')).toBeVisible();
      await scan('board');
      await switchTo('graph');
      await expect(page.locator('[data-graph-node]').first()).toBeVisible();
      await scan('graph');
      await switchTo('changes');
      await expect(page.locator('[data-team-changes]')).toBeVisible();
      await scan('changes');
      await openMenu('[data-team-open-activity]');
      await expect(side(page).locator('[data-team-activity-panel]')).toBeVisible();
      await side(page).locator('[data-team-message-toggle]').first().click();
      await scan('activity');
      await page.keyboard.press('Escape');
      await switchTo('overview');
      await board(page).locator('[data-team-preview-member="search-1"]').click();
      await expect(side(page).locator('[data-team-terminal-help]')).toBeVisible();
      await side(page).locator('[data-team-terminal-help] summary').click();
      await scan('terminal-help');
      await page.keyboard.press('Escape');
      await openMenu('[data-team-edit-limits]');
      await expect(side(page).locator('[data-team-limits]')).toBeVisible();
      await scan('usage');
      await page.keyboard.press('Escape');
      await switchTo('overview');
      await page.locator('button[data-team-task="search-task-01"]').click();
      await scan('task');
      await side(page).locator('[data-team-edit-task]').click();
      await scan('editor');
      await page.keyboard.press('Escape');
      await openMenu('[data-team-open-create]');
      await openOptional(page);
      for (const index of [0, 1]) await page.locator(`[data-team-member-more="${index}"]`).click();
      await page.locator('[data-team-goal-input]').fill('Rename the button ' + long);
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
  await page.locator('[data-rail-team]').click();
  const panel = group(page, 'attention');
  // Compact strip shows first 3 items and folds remaining 2 behind toggle.
  await expect(panel.locator('[data-team-approval]')).toHaveCount(3);
  await expect(panel.locator('[data-team-attention-toggle]')).toHaveText('展开其余 2 项');
  await panel.locator('[data-team-attention-toggle]').click();
  await expect(panel.locator('[data-team-approval]')).toHaveCount(5);
  await expect(panel.locator('[data-team-decision]')).toHaveCount(2);
  await expect(panel.locator('[data-team-jump-only]')).toHaveCount(3);
  await expect(panel.locator('[data-team-approval="sensitive"] [data-team-decision]')).toHaveCount(0);
  await expect(page.locator('[data-stage-page="team"]')).not.toContainText('hidden-canary');
  // Compact AcpRequestContent in team shows the same command as the global inbox.
  const read = (scope: Locator) => scope.locator('[data-request-content]').innerText();
  const denyContent = panel.locator('[data-team-approval="deny-only"] [data-request-content]');
  await expect(denyContent).toHaveAttribute('data-compact', 'true');
  const shownInTeam = await read(panel.locator('[data-team-approval="deny-only"]'));
  expect(shownInTeam).toContain('npm test');
  await page.locator('[data-inbox-trigger]').first().click();
  expect(await read(page.locator('[data-global-inbox] [data-inbox-request="deny-only"]'))).toContain('npm test');
  await page.keyboard.press('Escape');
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
  // What was settled in the inbox is gone from the team as well.
  await page.keyboard.press('Escape');
  await page.locator('[data-rail-team]').click();
  await expect(panel.locator('[data-team-approval]')).toHaveCount(3);
  await expect(panel.locator('[data-team-approval="approve-bad"]')).toHaveCount(0);
});

test('a request with a hidden value can be refused in the team, and only the session can approve it', async ({ page }) => {
  const team = sampleTeam();
  team.members[0].sessionId = 'approval-bg';
  const options = [{ optionId: 'yes', name: 'Allow once', kind: 'allow_once' }, { optionId: 'no', name: 'Deny once', kind: 'reject_once' }];
  await installAcpMock(page, { conversations: [
    snapshot({ id: 'active', timeline: [agentMessage('m1', 'Current conversation')] }),
    snapshot({ id: 'approval-bg', state: 'waiting_permission', pending: ['masked'], timeline: [toolItem('masked', {
      title: 'Fetch', toolKind: 'execute', rawInput: JSON.stringify({ command: 'curl -H "Authorization: Bearer canary-value" example.test', sandbox: false }),
      permission: { requestId: 'masked', turnId: 'turn-1', options },
    })] }),
  ] });
  await installDesktopFeatureStubs(page, { agentTeamsEnabled: true, teams: [team] });
  await openWorkbench(page);
  await page.locator('[data-rail-team]').click();
  const item = group(page, 'attention').locator('[data-team-approval="masked"]');
  await expect(item.locator('[data-request-masked]')).toContainText('请进入会话核对后批准');
  await expect(item.locator('[data-request-field="elevated"]')).toContainText('sandbox: false');
  await expect(item).not.toContainText('canary');
  await expect(item.locator('[data-team-decision="approve"]')).toHaveCount(0);
  const answers = () => page.evaluate(() => (window as unknown as { __acpTest: { answers: string[][] } }).__acpTest.answers);
  await item.locator('[data-team-open-request]').focus();
  // Command or Control is held, so the button is not what this key is for.
  await item.evaluate((node) => {
    const mac = /Mac/.test(navigator.platform);
    node.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true, metaKey: mac, ctrlKey: !mac }));
  });
  expect(await answers()).toEqual([]);
  await item.locator('[data-team-decision="deny"]').click();
  await expect(item).toHaveCount(0);
  expect(await answers()).toEqual([['approval-bg', 'masked', 'no']]);
});

test('both open tasks of 57 are on the first screen, and finished ones take one line until they are opened', async ({ page }) => {
  await prepare(page, [sampleTeam()]);
  await page.setViewportSize({ width: 1360, height: 900 });
  await expect(page.locator('[data-team-progress]')).toHaveText('55/57');
  // Single-focus canvas: no persistent 1/3 right pane or persistent goal fold bar.
  await expect(side(page)).toHaveCount(0);
  await expect(board(page).locator('details')).toHaveCount(0);
  // Team goal lives in the More menu and opens a lightweight SidePanel drawer.
  await teamMenu(page, '[data-team-open-goal]');
  await expect(side(page).locator('[data-team-goal-detail]')).toContainText('Keep Chinese search and indexing responsive');
  await page.keyboard.press('Escape');
  await expect(side(page)).toHaveCount(0);
  await expect(row(page, 'search-task-00')).toBeInViewport({ ratio: 1 });
  await expect(row(page, 'search-task-01')).toBeInViewport({ ratio: 1 });
  await expect(row(page, 'search-task-01')).toContainText('等 1 项前置');
  // A row is name, owner and state.
  await expect(row(page, 'search-task-00')).toHaveText('Implement search queriesWorker就绪');
  await expect(board(page).locator('[data-team-task]')).toHaveCount(2);
  const finished = page.locator('[data-team-finished="completed"]');
  await expect(finished).toHaveText('已完成55');
  await expect(finished).toBeInViewport({ ratio: 1 });
  expect(await teamCalls(page)).not.toContain('team_get_board');
  await checkLayout(page, 'team-1360');
  await finished.click();
  const done = group(page, 'completed').locator('[data-team-task]');
  await expect(done).toHaveCount(24);
  await page.locator('[data-team-next]').click();
  await expect(done.first()).toContainText('Index shard 26');
  await page.locator('[data-team-next]').click();
  await expect(done).toHaveCount(7);
  await done.last().click();
  await expect(side(page).locator('[data-team-result]')).toHaveText('Indexed successfully');
  await page.keyboard.press('Escape');
  await expect(side(page)).toHaveCount(0);
  await finished.click();
  await expect(done).toHaveCount(0);
});

test('filters, linked tasks, messages and terminal help stay usable at 720px', async ({ page }) => {
  await prepare(page, [sampleTeam()], 720);
  await checkLayout(page, 'team-720');
  const matches = group(page, 'matches').locator('[data-team-task]');
  await board(page).locator('[data-team-search]').fill('search/0.ts');
  await expect(matches).toHaveCount(1);
  await matches.click();
  await expect(side(page)).toContainText('Built index shard 56');
  await expect(side(page)).toContainText('Check sorting');
  await checkLayout(page, 'task-720');
  await side(page).locator('[data-team-dep="search-task-56"]').click();
  await expect(side(page).locator('[data-team-task-detail]')).toContainText('Index shard 56');
  await page.keyboard.press('Escape');
  await expect(side(page)).toHaveCount(0);
  await expect(page.locator('[data-stage-page="team"]')).toBeVisible();
  await board(page).locator('[data-team-search]').clear();
  await expect(group(page, 'next').locator('[data-team-task]')).toHaveCount(2);
  await board(page).locator('[data-team-filters]').click();
  const picker = board(page).locator('[data-team-task-picker]');
  await picker.getByText('按前置任务筛选').click();
  await picker.getByRole('searchbox').fill('shard 56');
  await picker.getByRole('button', { name: /Index shard 56/ }).click();
  await expect(matches).toHaveCount(1);
  await expect(matches).toContainText('Implement search');
  // Terminal help lives inside the member inspector drawer for terminal members.
  await board(page).locator('[data-team-preview-member="search-1"]').click();
  await side(page).locator('[data-team-terminal-help] summary').click();
  await expect(side(page).locator('[data-team-terminal-help]')).toContainText('CLIORA_TEAM_HELPER');
  await expect(side(page).locator('[data-team-terminal-help]')).not.toContainText('CLIORA_TEAM_TOKEN');
  await checkLayout(page, 'members-720');
  await openPanel(page, '用量与上限');
  await expect(side(page).locator('[data-team-metrics]')).toContainText('55/57');
  await side(page).locator('[data-team-usage-details] summary').click();
  await expect(side(page).locator('[data-team-metrics]')).toContainText('6.0 KiB');
  await expect(side(page).locator('[data-team-metrics]')).toContainText('投递 9 封');
  await openPanel(page, '动态');
  await expect(side(page).locator('[data-team-activity]')).toHaveCount(40);
  await checkLayout(page, 'activity-720');
  const first = side(page).locator('[data-team-mail-item="mail-0"]');
  await expect(first).toHaveCount(1);
  await first.getByRole('button', { name: 'Implement search queries' }).click();
  await expect(side(page).locator('[data-team-task-detail="search-task-00"]')).toBeVisible();
});

test('a task draft survives a look at the activity and keeps its dependencies on a short screen', async ({ page }) => {
  await prepare(page, [sampleTeam()], 720);
  await page.setViewportSize({ width: 720, height: 640 });
  await board(page).locator('[data-team-toggle-add-task]').click();
  const editor = side(page).locator('[data-team-inline-task-form]');
  const title = editor.getByRole('textbox', { name: '任务标题' });
  await expect(title).toBeFocused();
  await title.fill('Draft 31');
  await editor.locator('[data-team-task-goal]').fill('Keep the cross-page reference');
  const picker = editor.locator('[data-team-task-picker]');
  await picker.getByRole('button').first().click();
  await picker.getByRole('button', { name: /Index shard 56/ }).click();
  await page.keyboard.press('ControlOrMeta+Enter');
  await page.keyboard.press('Escape');
  await expect(editor).toHaveCount(0);
  await openPanel(page, '动态');
  await page.keyboard.press('Escape');
  await page.getByRole('button', { name: '继续编辑新任务' }).click();
  await expect(title).toHaveValue('Draft 31');
  await expect(title).toBeInViewport({ ratio: 1 });
  await expect(editor.locator('[data-team-task-goal]')).toHaveValue('Keep the cross-page reference');
  await expect(picker).toContainText('Index shard 56');
  await expect(page.locator('[data-team-progress]')).toHaveText('55/57');
  await editor.locator('[data-team-submit-task]').click();
  await expect(page.locator('[data-team-progress]')).toHaveText('55/58');
  await expect(editor).toHaveCount(0);
  await expect(group(page, 'next')).toContainText('Draft 31');
});

test('usage bursts update the open board without loading any snapshots and limits survive an explicit resume', async ({ page }) => {
  await prepare(page, [sampleTeam()]);
  const teamPage = page.locator('[data-stage-page="team"]');
  await openPanel(page, '用量与上限');
  await expect(side(page).locator('[data-team-tokens]')).toHaveText('20');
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
  await expect(side(page).locator('[data-team-tokens]')).toHaveText('100');
  await side(page).locator('[data-team-usage-details] summary').click();
  await expect(side(page).locator('[data-team-reported]')).toContainText('80 轮');
  await expect(side(page).locator('[data-team-reported]')).toContainText('输入 279 · 输出 0');
  await expect(side(page).locator('[data-team-cost]')).toContainText('$0.13');
  await checkLayout(page, 'usage-1360');
  const limit = side(page).locator('[data-team-limit="maxTotalWakes"]');
  await expect(limit).toHaveValue('16');
  await limit.fill('0');
  await expect(side(page).locator('[data-team-save-limits]')).toBeDisabled();
  await limit.fill('8');
  await checkLayout(page, 'limits-1360');
  await expect.poll(() => page.evaluate(() => (window as unknown as TeamTestWindow).__featureStubState.teamCalls)).toEqual([]);
  await side(page).locator('[data-team-save-limits]').click();
  await page.keyboard.press('Escape');
  await expect(teamPage.locator('[data-team-status="waiting_human"]')).toBeVisible();
  await expect(group(page, 'attention').locator('[data-team-waits="limit"]')).toContainText('已达到上限');
  await expect(teamPage.locator('[data-team-resume]')).toBeDisabled();
  await group(page, 'attention').getByRole('button', { name: '调整上限' }).click();
  await limit.fill('12');
  await side(page).locator('[data-team-save-limits]').click();
  await expect(side(page).locator('[data-team-wakes]')).toHaveText('8 / 12');
  await page.keyboard.press('Escape');
  await expect(teamPage.locator('[data-team-status="waiting_human"]')).toBeVisible();
  await teamPage.locator('[data-team-resume]').click();
  await expect(teamPage.locator('[data-team-status="active"]')).toBeVisible();
  await openPanel(page, '用量与上限');
  await expect(side(page).locator('[data-team-wakes]')).toHaveText('8 / 12');
  await page.evaluate(() => {
    const win = window as unknown as TeamTestWindow;
    win.__featureStubState.teamCalls.length = 0;
    win.__featureStubState.teams.get('search')!.team.autoWakeCount = 9;
    for (let i = 0; i < 60; i++) win.__emitFeatureEvent('cliora:team-updated', { teamId: 'search' });
  });
  await expect(side(page).locator('[data-team-wakes]')).toHaveText('9 / 12');
  const calls = await page.evaluate(() => (window as unknown as TeamTestWindow).__featureStubState.teamCalls);
  expect(calls.filter((command) => command === 'team_get_overview')).toHaveLength(1);
  expect(calls.filter((command) => command === 'team_list').length).toBeLessThanOrEqual(1);
  expect(calls).not.toContain('team_get_detail');
});

test('team creation keeps dependency keys, quoted argv and distinct acceptance lines when tasks change', async ({ page }) => {
  await prepare(page, [], 720);
  await openPaneMenuItem(page, '新建团队');
  const form = page.locator('[data-team-launch-dialog]');
  await openOptional(form);
  await form.locator('[data-team-name-input]').fill('Gate team');
  await form.locator('[data-team-goal-input]').fill('Verify command quoting');
  await selectCustomWorkspace(page, form, '/workspace/project');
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
  await fourth.getByRole('radio', { name: '成员复核' }).click();
  const reviewNotes = fourth.locator('[data-team-task-gate-instructions]');
  await reviewNotes.fill('🟢'.repeat(1025));
  await expect(fourth.locator('[data-team-task-error]')).toContainText('复核说明');
  await expect(page.locator('[data-team-create-submit]')).toBeDisabled();
  await reviewNotes.fill('🟢'.repeat(1024));
  await expect(fourth.locator('[data-team-task-error]')).toHaveCount(0);
  await fourth.getByRole('radio', { name: '命令验证' }).click();
  await expect(page.locator('[data-team-create-submit]')).toBeDisabled();
  const cmd = fourth.locator('[data-team-task-gate-cmd]');
  await cmd.fill('node "a b.js');
  await expect(fourth.locator('[data-team-task-error]')).toBeVisible();
  await cmd.fill('node "a b.js" --name "team test"');
  await expect(fourth.locator('[data-team-task-error]')).toHaveCount(0);
  await checkLayout(page, 'launch-gate-720');
  await page.getByRole('checkbox', { name: '创建后立即启动全部成员会话' }).uncheck();
  await page.locator('[data-team-create-submit]').click();
  await openPanel(page, '用量与上限');
  await expect(side(page).locator('[data-team-wakes]')).toHaveText('0 / 30');
  await side(page).locator('[data-team-usage-details] summary').click();
  await expect(side(page).locator('[data-team-metrics]')).toContainText('仅团队负责人可新建任务');
  const created = await page.evaluate(() => [...(window as unknown as TeamTestWindow).__featureStubState.teams.values()][0]);
  expect(created.tasks).toHaveLength(3);
  expect(created.team.config.leadOnlyPlanning).toBe(true);
  expect(created.tasks[2].dependsOn).toEqual([created.tasks[1].id]);
  expect(created.tasks[1].dependsOn).toEqual([created.tasks[0].id]);
  expect(created.tasks[2].verificationGate).toMatchObject({ command: 'node', args: ['a b.js', '--name', 'team test'] });
  expect(created.tasks[2].goal).toBe('Run the tests once.');
  expect(created.tasks[2].acceptanceCriteria).toEqual(['Case A, case B', 'Case C']);
  await page.keyboard.press('Escape');
  await group(page, 'next').locator('[data-team-task]').filter({ hasText: 'Fourth' }).click();
  await side(page).locator('[data-team-edit-task]').click();
  const editor = side(page).locator('[data-team-inline-task-form]');
  await expect(editor.locator('[data-team-task-gate-cmd]')).toHaveValue('node "a b.js" --name "team test"');
  await expect(editor.locator('[data-team-task-picker]')).toContainText('Third');
  await editor.locator('[data-team-task-goal]').fill('Recheck against saved metadata.');
  await editor.locator('[data-team-submit-task]').click();
  await expect(side(page).locator('[data-team-task-detail]')).toContainText('Recheck against saved metadata.');
});

test('switching teams isolates drafts and destructive actions require fresh confirmation', async ({ page }) => {
  const first = sampleTeam();
  Object.assign(first.tasks[0], {
    status: 'verifying', startedAt: 20, claimedByMemberId: 'search-1', resultSummary: 'Version one',
  });
  await prepare(page, [first, sampleTeam('another')]);
  const team = page.locator('[data-stage-page="team"]');
  await row(page, 'search-task-00').click();
  const approve = side(page).locator('[data-team-task-approve-gate]');
  await approve.click();
  const confirm = page.locator('.confirmation-dialog');
  await expect(confirm).toContainText('Implement search queries');
  await page.evaluate(() => {
    const state = (window as unknown as TeamTestWindow).__featureStubState;
    Object.assign(state.teams.get('search')!.tasks[0], { startedAt: 21, resultSummary: 'Version two' });
  });
  await confirm.getByRole('button', { name: '放行' }).click();
  await expect(team.locator('[data-team-error]')).toBeVisible();
  await expect(side(page).locator('[data-team-result]')).toHaveText('Version two');
  await expect(approve).toHaveCount(1);
  await page.keyboard.press('Escape');
  await expect(side(page)).toHaveCount(0);
  await expect(row(page, 'search-task-00')).toBeFocused();
  await commandBar(page).locator('[data-team-mailbox-input]').fill('Do not cross teams.');
  await teamMenu(page, '[data-team-switch="another"]');
  await expect(row(page, 'another-task-00')).toBeVisible();
  await expect(commandBar(page).locator('[data-team-mailbox-input]')).toHaveValue('');
  await page.locator('[data-rail-team="search"]').click();
  await expect(commandBar(page).locator('[data-team-mailbox-input]')).toHaveValue('Do not cross teams.');
  await page.locator('[data-rail-team="another"]').click();
  await teamMenu(page, '[data-team-disband]');
  await expect(confirm).toContainText('另一支团队');
  await confirm.getByRole('button', { name: '取消' }).click();
  await expect(team.locator('[data-team-status="active"]')).toBeVisible();
  await teamMenu(page, '[data-team-disband]');
  await confirm.getByRole('button', { name: '解散团队' }).click();
  await expect(team.locator('[data-team-status="disbanded"]')).toBeVisible();
  await expect(commandBar(page)).toHaveCount(0);
  await expect(team.locator('[data-team-toggle-add-task], [data-team-pause], [data-team-resume]')).toHaveCount(0);
  await page.locator('[data-team-finished="completed"]').click();
  await expect(group(page, 'completed').locator('[data-team-task]')).toHaveCount(24);
  await group(page, 'completed').locator('[data-team-task]').first().click();
  await expect(side(page).locator('[data-team-task-detail]')).toBeVisible();
  await expect(side(page).locator('[data-team-task-skip], [data-team-edit-task], [data-team-task-retry]')).toHaveCount(0);
});

test('a path conflict names the task that holds the files, and who has to wait', async ({ page }) => {
  const data = sampleTeam();
  const active = data.tasks[54];
  Object.assign(active, { status: 'in_progress', claimedByMemberId: data.members[0].id, ownedPaths: ['src/**/*.ts'], startedAt: 5 });
  Object.assign(data.tasks[1], { status: 'ready' });
  const conflict = { conflictingTaskId: active.id, existingPattern: 'src/**/*.ts', requestedPattern: 'src/' + 'long'.repeat(45) + '.ts' };
  Object.assign(data, { leaseWarnings: { [data.tasks[0].id]: conflict, [data.tasks[1].id]: conflict } });
  await prepare(page, [data], 720);
  const attention = group(page, 'attention');
  await expect(attention.locator('[data-team-conflict]')).toHaveCount(2);
  await expect(row(page, 'search-task-00')).toContainText('「Index shard 54」正在使用 src/**/*.ts');
  // Nobody is assigned: every member who could take it is blocked, not one of them.
  await expect(row(page, 'search-task-01')).toContainText('能接手的成员都要等');
  await checkLayout(page, 'conflicts-720');
  await row(page, 'search-task-00').getByRole('button', { name: '查看占用任务' }).click();
  await expect(side(page).locator('[data-team-task-detail]')).toContainText(active.title);
});

test('team launch validates scope, bounds parallel starts and keeps successful sessions after one failure', async ({ page }) => {
  await prepare(page, []);
  await openPaneMenuItem(page, '新建团队');
  const form = page.locator('[data-team-launch-dialog]');
  await openOptional(form);
  await form.locator('[data-team-name-input]').fill('Local only');
  const submit = page.locator('[data-team-create-submit]');
  await expect(submit).toBeDisabled();
  await selectCustomWorkspace(page, form, '/workspace/other');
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
  await expect(group(page, 'attention').locator('[data-team-failed-start]')).toContainText('Member setup failed');
  const setup = await page.evaluate(() => {
    const win = window as unknown as TeamTestWindow & { __teamStartStats: { peak: number; attempted: string[] } };
    return { ...win.__teamStartStats, detail: [...win.__featureStubState.teams.values()][0] };
  });
  expect(setup.peak).toBe(2);
  expect(new Set(setup.attempted).size).toBe(5);
  expect(setup.detail.members.find((member) => member.isLead)?.id).toBe(setup.attempted[4]);
  expect(setup.detail.team.projectId).toBeNull();
  expect(setup.detail.members.filter((member) => member.sessionId)).toHaveLength(4);
  // The list and the page name the same member, and either can try again.
  const failed = page.locator('[data-rail-member][data-failed]');
  await expect(failed).toHaveCount(1);
  await expect(failed).toContainText('启动失败');
  await failed.getByRole('button').first().click();
  await expect(side(page).locator('[data-team-member-inspector]')).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(board(page).locator('[data-team-launch-error]')).toContainText('Member setup failed');
  await expect(page.locator('[data-team-launch-member]')).toHaveCount(1);
  await page.locator('[data-team-launch-member]').click();
  await expect(page.locator('[data-team-launch-member], [data-team-launch-error], [data-team-failed-start], [data-rail-member]')).toHaveCount(0);
});

test('a reference-only message is labelled and never becomes the default for the next handoff', async ({ page }) => {
  await prepare(page, [sampleTeam()], 720);
  const options = commandBar(page).locator('[data-team-mail-options]');
  const inboxOnly = commandBar(page).locator('[data-team-inbox-only]');
  await options.click();
  await expect(inboxOnly).not.toBeChecked();
  await inboxOnly.check();
  await commandBar(page).getByRole('button', { name: '收件人' }).click();
  await page.getByRole('option', { name: 'Worker' }).click();
  await commandBar(page).locator('[data-team-mailbox-input]').fill('Reference notes');
  await commandBar(page).locator('[data-team-mailbox-send]').click();
  await openPanel(page, '动态');
  const sent = (text: string) => side(page).locator('[data-team-mail-item]').filter({ hasText: text });
  await expect(sent('Reference notes')).toContainText('仅放入收件箱');
  await expect(sent('Reference notes')).toContainText('你 → Worker');
  await expect(sent('Reference notes')).not.toContainText('团队通知');
  await page.keyboard.press('Escape');
  await options.click();
  await expect(inboxOnly).not.toBeChecked();
  await commandBar(page).locator('[data-team-mailbox-input]').fill('Action requested');
  await commandBar(page).locator('[data-team-mailbox-send]').click();
  await openPanel(page, '动态');
  await expect(sent('Action requested')).toContainText('已投递');
});

test('the first read of a team follows subscription and still loads if the event host rejects it', async ({ page }) => {
  await prepare(page, [sampleTeam()]);
  const workspace = page.locator('[data-team-workspace]');
  const trigger = page.locator('[data-rail-team]');
  await page.keyboard.press('Escape');
  await expect(workspace).toHaveCount(0);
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
    const beforeListen = teamCalls.filter((cmd) => cmd.startsWith('team_get_')).length;
    teams.get('search')!.members[0].tokensUsed = 63;
    win.__releaseSubscription();
    return beforeListen;
  });
  expect(reads).toBe(0);
  await openPanel(page, '用量与上限');
  await expect(side(page).locator('[data-team-tokens]')).toHaveText('63');
  await page.keyboard.press('Escape');
  await page.keyboard.press('Escape');
  await expect(workspace).toHaveCount(0);
  await trigger.click();
  await openPanel(page, '用量与上限');
  await expect(side(page).locator('[data-team-tokens]')).toHaveText('63');
  expect(await page.evaluate(() => (window as unknown as ListenWindow).__listenAttempts)).toBe(2);
});

test('orchestration modes (auto/semi_auto/manual), semi-auto dispatch ready, bypass vs cascade_cancel skip, and terminal member nudge', async ({ page }) => {
  const data = sampleTeam();
  // Bind a live terminal session to terminal member `search-1` so TeamMemberInspector renders `[data-team-nudge-terminal]`.
  data.members[1].sessionId = 'term-worker';
  // Create a 3-task dependency chain for bypass & cascade_cancel testing:
  // ready-a -> blocked-b -> blocked-c, and ready-d -> blocked-e
  data.tasks = [
    {
      ...data.tasks[0],
      id: 't-ready-a', title: '基础接口', status: 'ready', dependsOn: [], verificationGate: null,
    },
    {
      ...data.tasks[1],
      id: 't-blocked-b', title: '下游集成 B', status: 'blocked', assignedMemberId: 'search-1', dependsOn: ['t-ready-a'], verificationGate: null,
    },
    {
      ...data.tasks[1],
      id: 't-ready-d', title: '待取消前置 D', status: 'ready', dependsOn: [], verificationGate: null,
    },
    {
      ...data.tasks[1],
      id: 't-blocked-e', title: '级联下游 E', status: 'blocked', dependsOn: ['t-ready-d'], verificationGate: null,
    },
  ];
  await prepare(page, [data], 1360, [{
    id: 'term-worker',
    toolId: 'codex',
    projectId: null,
    directory: data.members[1].worktreePath ?? '/workspace/project',
    mode: 'normal',
    running: true,
    exitCode: null,
  }]);
  const teamPage = page.locator('[data-stage-page="team"]');

  // 1) Default orchestration mode is auto; switch to semi_auto via More menu -> shows pending dispatch bar.
  await expect(teamPage.locator('[data-team-orchestration-mode="auto"]')).toBeVisible();
  await teamMenu(page, '[data-team-mode-option="semi_auto"]');
  await expect(teamPage.locator('[data-team-orchestration-mode="semi_auto"]')).toBeVisible();
  await expect(teamPage.locator('[data-team-semi-auto-pending]')).toBeVisible();

  // Switch to manual -> semi-auto pending dispatch banner hides.
  await teamMenu(page, '[data-team-mode-option="manual"]');
  await expect(teamPage.locator('[data-team-orchestration-mode="manual"]')).toBeVisible();
  await expect(teamPage.locator('[data-team-semi-auto-pending]')).toHaveCount(0);

  // Back to semi_auto -> skip t-ready-a with 'bypass' unblocks downstream t-blocked-b to ready!
  await teamMenu(page, '[data-team-mode-option="semi_auto"]');
  await row(page, 't-ready-a').click();
  await side(page).locator('[data-team-task-skip="t-ready-a"]').click();
  await side(page).locator('[data-team-skip-mode="bypass"]').click();
  await side(page).locator('[data-team-confirm-skip="t-ready-a"]').click();
  const confirm = page.locator('.confirmation-dialog');
  await confirm.getByRole('button', { name: '跳过' }).click();
  await expect(side(page).locator('[data-team-task-detail="t-ready-a"]')).toHaveAttribute('data-status', 'cancelled');
  await page.keyboard.press('Escape');
  await expect(row(page, 't-blocked-b')).toHaveAttribute('data-status', 'ready');

  // Skip t-ready-d with 'cascade_cancel' cancels both t-ready-d and downstream t-blocked-e!
  await row(page, 't-ready-d').click();
  await side(page).locator('[data-team-task-skip="t-ready-d"]').click();
  await side(page).locator('[data-team-skip-mode="cascade_cancel"]').click();
  await side(page).locator('[data-team-confirm-skip="t-ready-d"]').click();
  await confirm.getByRole('button', { name: '跳过' }).click();
  await page.keyboard.press('Escape');
  await expect(row(page, 't-blocked-e')).toHaveCount(0);
  await expect(page.locator('[data-team-finished="cancelled"]')).toContainText('3');

  // One-click dispatch all ready tasks (t-blocked-b) moves it to running!
  await teamPage.locator('[data-team-dispatch-all]').click();
  await expect(group(page, 'running').locator('[data-team-task="t-blocked-b"]')).toBeVisible();

  // Terminal member inspector unconditionally renders and triggers one-click task nudge (`team_nudge_terminal_member`).
  await board(page).locator('[data-team-preview-member="search-1"]').click();
  const nudgeBtn = side(page).locator('[data-team-nudge-terminal]');
  await expect(nudgeBtn).toBeVisible();
  await expect(nudgeBtn).toBeEnabled();
  await nudgeBtn.click();
  await expect.poll(() => page.evaluate(() => (
    window as unknown as {
      __featureStubState: { teamNudges: Array<{ teamId: string; memberId: string; taskId: string | null }> };
    }
  ).__featureStubState.teamNudges)).toEqual([
    { teamId: 'search', memberId: 'search-1', taskId: 't-blocked-b' },
  ]);
});
