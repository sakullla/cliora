/**
 * Teams, comparisons, the inbox, diagnostics, the first-use guide and the flows of the side panel. Synthetic IPC in
 * Chromium, never native acceptance. The pages come from the same mocks as the specs in tests/ui, which Vite loads
 * from TypeScript, so a picture and its test cannot drift apart.
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium } from '@playwright/test';
import { createServer } from 'vite';
import { homeData, installHomeFixtures } from './capture-home-fixtures.mjs';
import { installFlowFixture } from './capture-flow-fixtures.mjs';
import { installPromptFixtureBridge } from './capture-prompt-fixtures.mjs';
import { browserLocale, captureLanguage, captureText, captureViewport, findOverflow, fixDensity, isMainModule, localeOut, localeSuffix, openCli, openPage, parseCaptureArgs, planTasks, previousCaptureCleanup, resolveCaptureDensity, resolveCaptureLocales, runPool, settleCapture, startPreview, writeGallery } from './capture-ready.mjs';
import { mock } from './capture-ui-mock.mjs';

const root = fileURLToPath(new URL('../', import.meta.url));

/** The mocks of the specs: conversations, teams and comparisons. */
async function loadMocks() {
  const server = await createServer({ root, configFile: false, logLevel: 'silent', appType: 'custom', server: { middlewareMode: true, hmr: false, ws: false }, optimizeDeps: { noDiscovery: true } });
  try { return { ...await server.ssrLoadModule('/tests/ui/acpMock.ts'), ...await server.ssrLoadModule('/tests/ui/fixtures.ts') }; }
  finally { await server.close(); }
}

const say = (locale, zh, en) => locale === 'en' ? en : zh;
const allow = { optionId: 'yes', name: 'Allow once', kind: 'allow_once' };
const deny = { optionId: 'no', name: 'Deny once', kind: 'reject_once' };

function teamDetail(locale, { interrupted = false } = {}) {
  const word = (zh, en) => say(locale, zh, en);
  const task = (id, title, status, dependsOn = [], extra = {}) => ({
    id, teamId: 'T', title, goal: word('完成后能独立验收。', 'Done when it can be checked by itself.'), status, priority: 0, assignedMemberId: 'm1', claimedByMemberId: null, dependsOn, ownedPaths: ['src/search'],
    acceptanceCriteria: [word('相关用例通过', 'The related tests pass')], verificationGate: null, upstreamSummary: '', resultSummary: '', lastGateDiagnostic: null, statusReason: null,
    autoRounds: 0, gateRetries: 0, maxRetries: 2, createdAt: 1, updatedAt: 1, startedAt: null, completedAt: null, ...extra,
  });
  const message = (n, kind, subject, body, fromMemberId, toMemberId, taskId = null) => ({ id: `msg-${n}`, teamId: 'T', fromMemberId, toMemberId, taskId, kind, subject, body, deliveryState: 'delivered', readAt: null, createdAt: 1782000000000 + n });
  return {
    team: {
      id: 'T', name: word('检索与索引', 'Search and index'), goal: word('为记录页加入全文检索，并保持旧库可升级。', 'Add full-text search to the records and keep old databases upgradable.'),
      status: interrupted ? 'paused' : 'active', projectId: null, workspaceDir: '/workspace', maxConcurrency: 2,
      maxAutoRounds: 6, maxGateRetries: 2, costBudgetUsd: null, autoWakeCount: 3, mailboxCount: 2, retryCount: 1, estimatedCostUsd: 0.14,
      pauseReason: interrupted ? word('应用重启，团队已进入安全待命状态', 'App restarted; team is on safe standby') : null,
      config: { orchestrationMode: 'auto', ...(interrupted ? { preRestartActive: true } : {}) }, createdAt: 1, updatedAt: 1,
    },
    members: [['规划', 'Planning', interrupted ? null : 's-lead'], ['实现', 'Implementation', interrupted ? null : 's-back'], ['复核', 'Review', null]].map(([zh, en, sessionId], index) => ({
      id: `m${index}`, teamId: 'T', name: word(zh, en), role: word(zh, en), rolePrompt: '', isLead: !index, toolId: 'codex', launchMode: 'acp', model: index === 1 ? 'gpt-5.4' : null, permissionProfile: 'workspace_safe', sessionId,
      nativeSessionId: interrupted && index < 2 ? `native-m${index}` : null,
      lastSessionId: interrupted && index < 2 ? `prev-s-${index}` : null,
      worktreePath: index === 1 ? '/workspace/.wt/m1' : null, sharedDirectory: index !== 1,
      status: interrupted && index < 2 ? 'paused' : index === 1 && !interrupted ? 'busy' : 'idle',
      transportMode: 'mcp', autoWakeCount: 0, tokensUsed: index === 1 ? 18400 : 6200, estimatedCostUsd: index === 1 ? 0.1 : 0.04, lastActiveAt: null, createdAt: 1, updatedAt: 1,
    })),
    tasks: [
      task('a', word('确定索引结构', 'Choose the index structure'), 'completed', [], { completedAt: 9, resultSummary: word('使用外部内容表。', 'Uses an external content table.') }),
      task('b', word('实现检索查询', 'Write the search query'), interrupted ? 'paused' : 'in_progress', ['a'], { claimedByMemberId: 'm1', startedAt: 5 }),
      task('c', word('迁移旧库，包括中断后恢复', 'Migrate old databases, also after an interruption'), interrupted ? 'verifying' : 'failed', ['a'], {
        claimedByMemberId: interrupted ? 'm1' : null,
        startedAt: interrupted ? 6 : null,
        statusReason: interrupted ? null : word('1 项测试未通过', '1 test failed'),
        lastGateDiagnostic: interrupted ? null : 'AssertionError: expected schema_version 49',
      }),
      task('d', word('结果列表与高亮', 'Result list and highlights'), 'ready', ['b']),
      task('e', word('端到端回归', 'End-to-end regression'), 'blocked', ['c', 'd'], { assignedMemberId: 'm2' }),
    ],
    activeLeases: [], mailbox: [
      message(1, 'direct', word('索引结构', 'Index structure'), word('采用外部内容表，迁移时分批写入。', 'We use an external content table and migrate in batches.'), 'm0', null),
      message(2, 'direct', word('迁移', 'Migration'), word('旧库的用例还有一项失败，正在处理。', 'One test for old databases still fails; I am on it.'), 'm1', 'm0', 'c'),
    ],
    metrics: { autoWakeCount: 3, mailboxCount: 2, retryCount: 1, totalTokens: 24600, estimatedCostUsd: 0.14, totalTasks: 5, readyTasks: 1, blockedTasks: 1, activeTasks: interrupted ? 1 : 1, waitingHumanTasks: 0, pausedTasks: interrupted ? 1 : 0, completedTasks: 1, failedTasks: interrupted ? 0 : 1, activeLeases: 0, interruptedMembers: interrupted ? 2 : 0 },
  };
}

/** The workbench with conversations, a team or a comparison. */
async function workbench(page, { mocks, theme, locale }, { conversations, teams, compareGroups, workspaceGitChanges, workspaceGitDiffs }) {
  await mocks.installAcpMock(page, { conversations: conversations(mocks), theme });
  await mocks.installDesktopFeatureStubs(page, {
    agentTeamsEnabled: true,
    ...(teams ? { teams } : {}),
    ...(compareGroups ? { compareGroups } : {}),
    ...(workspaceGitChanges ? { workspaceGitChanges } : {}),
    ...(workspaceGitDiffs ? { workspaceGitDiffs } : {}),
  });
  await page.addInitScript((language) => localStorage.setItem('cliora:language', language), locale);
}
const openWorkbench = async (page, t) => { await openPage(page, t, '工作台'); };
/** A narrow window keeps the sessions in the switcher of its title bar. */
async function chooseInRail(page, entry) {
  const switcher = page.locator('[data-narrow-session-switcher] button').first();
  await entry.or(switcher).first().waitFor();
  if (!await entry.isVisible()) await switcher.click();
  await entry.click();
}
const talk = (mocks, id, title, text, extra = {}) => mocks.snapshot({ id, directory: '/workspace', info: { title, updatedAt: null, usage: null }, timeline: [mocks.agentMessage(`m-${id}`, text)], ...extra });
const request = (mocks, id, input) => mocks.toolItem(id, { title: 'Run', toolKind: 'execute', rawInput: JSON.stringify(input), permission: { requestId: id, turnId: 'turn-1', options: [allow, deny] } });

const TEAM_GIT_CHANGES = {
  '/workspace': { available: true, branch: 'main', truncated: false, files: [] },
  '/workspace/.wt/m1': {
    available: true,
    branch: 'team/search-query',
    truncated: false,
    files: [
      { path: 'src/search.ts', oldPath: null, status: 'modify', staged: false, unstaged: true, additions: 28, deletions: 4 },
      { path: 'src/migrate.ts', oldPath: null, status: 'add', staged: false, unstaged: true, additions: 46, deletions: 0 },
    ],
  },
};

const TEAM_GIT_DIFFS = {
  '/workspace/.wt/m1::src/migrate.ts': {
    path: 'src/migrate.ts',
    oldPath: null,
    change: 'add',
    oldText: '',
    newText: 'export function migrateSchema(version: number) {\n  return Math.max(version, 49);\n}\n',
    isBinary: false,
    partial: false,
    truncated: false,
  },
  '/workspace/.wt/m1::src/search.ts': {
    path: 'src/search.ts',
    oldPath: null,
    change: 'modify',
    oldText: 'export function search(query: string) {\n  return query.trim();\n}\n',
    newText: 'export function search(query: string, limit = 50) {\n  const normalized = query.trim().toLowerCase();\n  return { normalized, limit };\n}\n',
    isBinary: false,
    partial: false,
    truncated: false,
  },
};

async function installTeam(page, ctx, { interrupted = false } = {}) {
  const { locale } = ctx;
  await workbench(page, ctx, {
    teams: [teamDetail(locale, { interrupted })],
    workspaceGitChanges: TEAM_GIT_CHANGES,
    workspaceGitDiffs: TEAM_GIT_DIFFS,
    conversations: (mocks) => interrupted
      ? [talk(mocks, 'solo', say(locale, '单独的会话', 'A session by itself'), 'Hello')]
      : [
          talk(mocks, 'solo', say(locale, '单独的会话', 'A session by itself'), 'Hello'),
          talk(mocks, 's-lead', say(locale, '规划', 'Planning'), say(locale, '已拆分 5 项任务，优先推进索引结构与迁移回归。', 'Split the goal into 5 tasks, prioritizing index schema and migration tests.')),
          mocks.snapshot({
            id: 's-back',
            directory: '/workspace/.wt/m1',
            state: 'waiting_permission',
            info: { title: say(locale, '实现', 'Implementation'), updatedAt: null, usage: null },
            pending: ['check'],
            timeline: [
              mocks.agentMessage('m-back-1', say(locale, '已完成外部内容表检索查询，准备运行全量验证。', 'Implemented external-content full-text search query and ready to run verification.')),
              request(mocks, 'check', { command: 'npm run check' }),
            ],
          }),
        ],
  });
}
async function openTeam(page, t) {
  await openWorkbench(page, t);
  await chooseInRail(page, page.locator('[data-group="team:T"] [data-rail-team]'));
  await page.locator('[data-team-overview]').waitFor();
  await page.locator('[data-team-member-card="m1"]').waitFor();
}

const REPLIES = {
  zh: '已为登录接口加入限流。\n\n- 每个账号每分钟最多 5 次\n- 超出后返回 `429`，并写明重试时间\n\n单元测试覆盖了边界与恢复。',
  en: 'The sign-in endpoint is rate limited now.\n\n- At most 5 attempts per account and minute\n- More return `429` with the time to retry\n\nUnit tests cover the limits and the recovery.',
};
async function installCompare(page, ctx) {
  const { locale } = ctx;
  const ids = ['a', 'b', 'c'];
  await workbench(page, ctx, {
    conversations: (mocks) => ids.map((id) => talk(mocks, id, `${say(locale, '会话', 'Session')} ${id}`, REPLIES[locale], { state: 'ready', lastTurnReason: 'end_turn', directory: `/repo/${id}` })),
    compareGroups: [{
      id: 'cmp', title: say(locale, '登录限流', 'Sign-in rate limit'), repositoryRoot: '/repo', adoptedCandidateId: null, createdAt: 1, updatedAt: 1,
      data: { prompt: say(locale, '为登录接口加入限流，并补充单元测试', 'Rate limit the sign-in endpoint and add unit tests'), baseRef: 'origin/main', candidates: ids.map((id, index) => ({
        id, sessionId: id, label: ['Codex · 5.2', 'Claude Code', 'Gemini CLI'][index], toolId: index === 1 ? 'claude_code' : 'codex', mode: 'normal', interaction: 'acp', launchError: null,
        branch: `cliora/${id}`, worktreePath: `/repo/${id}`, startedAt: 1, finishedAt: 125000,
      })) },
    }],
  });
  await page.addInitScript(() => {
    const { invoke } = window.__TAURI_INTERNALS__;
    window.__TAURI_INTERNALS__.invoke = async (command, args = {}) => {
      const file = (name, additions) => ({ path: name, oldPath: null, status: 'modify', staged: false, unstaged: true, additions, deletions: 4 });
      if (command === 'acp_worktree_changes' || command === 'workspace_git_changes') return { available: true, reason: null, branch: 'b', truncated: false, files: [file('src/login.ts', 38), file(`src/${String(args.sessionId ?? args.directory).slice(-1)}.ts`, 12)] };
      if (command === 'inspect_worktree_cleanup') {
        const id = String(args.path).slice(-1);
        return { managed: true, worktreePath: args.path, mainCheckout: '/repo', branch: `cliora/${id}`, missing: false, otherRunningSessions: [], dirtyFiles: id === 'b' ? ['M src/login.ts'] : [], unmergedCommits: id === 'b' ? ['def5678 limit logins'] : [], cleanAndMerged: id !== 'b', detail: null };
      }
      return invoke(command, args);
    };
  });
}
async function openCompare(page, t) {
  await openWorkbench(page, t);
  await chooseInRail(page, page.locator('[data-compare-group-summary="cmp"]'));
  await page.locator('[data-compare-column="a"] [data-compare-reply] li').first().waitFor();
}

const NAMES = { claude_code: 'Claude Code', codex: 'Codex', pi: 'Pi' };
const own = (toolId, id, category, severity, title, detail, actions = []) => ({ id, category, severity, title, detail, toolId, toolName: NAMES[toolId], actions });
const installed = (toolId) => own(toolId, `install:${toolId}`, 'installation', 'ok', `${NAMES[toolId]} 已安装`, '/opt/homebrew/bin');
const REPORTS = {
  claude_code: [installed('claude_code'), own('claude_code', 'dep:claude_code:Git Bash', 'installation', 'warning', '缺失必要依赖 Git Bash', '未找到 bash.exe', [{ kind: 'open_url', label: '安装说明', url: 'https://example.test/git' }])],
  codex: [installed('codex'), own('codex', 'config-conflict:codex', 'configuration', 'warning', 'Codex 原生配置存在外部修改冲突', 'config.toml 被外部修改', [{ kind: 'open_config', label: '前往配置' }]),
    own('codex', 'account-managed:codex', 'account', 'warning', 'Codex 受管账号需要重新登录', '当前配置使用的受管账号已退出登录：Work。', [{ kind: 'open_accounts', label: '打开账号管理' }])],
  pi: [installed('pi')],
};
async function installDoctor(page, { theme, locale }) {
  await page.addInitScript(installHomeFixtures, { tools: Object.keys(NAMES), theme, data: homeData({ business: false, directories: 1 }), storage: { 'cliora:language': locale } });
  await page.addInitScript((reports) => {
    const { invoke } = window.__TAURI_INTERNALS__;
    window.__TAURI_INTERNALS__.invoke = async (command, args) => command === 'run_doctor'
      ? { scopeToolId: args.toolId, summary: {}, items: reports[args.toolId] ?? [], toolFiles: args.toolId ? [{ toolId: args.toolId, appliedFileState: args.toolId === 'codex' ? 'changed' : 'unchanged', nativeFiles: [{ role: 'settings', path: `/Users/demouser/accounts/${args.toolId}/settings.json` }] }] : [] }
      : invoke(command, args);
  }, REPORTS);
}
async function installGuide(page, { theme, locale }) {
  await page.addInitScript(installHomeFixtures, { tools: [], theme, data: { projects: [], workspaces: [], live: [], recent: [] }, storage: { 'cliora:language': locale } });
  await page.addInitScript((names) => {
    const { invoke } = window.__TAURI_INTERNALS__;
    const supported = { state: 'supported', reason: '' };
    window.__TAURI_INTERNALS__.invoke = async (command, args) => {
      if (command === 'get_bootstrap') { const value = await invoke(command, args); value.preferences.onboarding_completed = false; return value; }
      if (command === 'list_cli_adapters') return { registered: Object.entries(names).map(([id, name]) => ({ id, name, interfaceFormats: [], launchForm: 'terminal', launch: supported, nativeConfig: supported })), managedIds: [], preservedUnknown: [] };
      if (command === 'scan_installed_tools_fast') return Object.entries(names).map(([toolId, name]) => ({ toolId, name, installed: toolId !== 'pi', version: toolId === 'pi' ? null : '1.2.3', managed: false, launchForm: 'terminal', capabilities: {} }));
      return invoke(command, args);
    };
  }, NAMES);
}

async function installFlows(page, { theme, locale }) {
  await page.addInitScript(mock, theme);
  await page.addInitScript(installPromptFixtureBridge);
  await page.addInitScript(installFlowFixture);
  await page.addInitScript((language) => localStorage.setItem('cliora:language', language), locale);
}
const panel = (page) => page.locator('dialog[data-side-panel]');
const at = (page, name) => page.locator(`dialog[data-side-panel] [data-flow-step="${name}"]`).waitFor();
const flow = (page, change) => page.evaluate((code) => { new Function('state', code)(window.__flow); }, change);
const distill = (kind) => async (page, t) => {
  await openPage(page, t, '记录');
  // A narrow window shows the list first and the record after a choice.
  const opener = page.locator('[data-message-id="m2"]').first().locator(`[data-distill-action="${kind}"]`);
  const record = page.locator('[data-session-id]').first();
  await record.waitFor();
  if (page.viewportSize().width <= 900 && !await opener.isVisible()) await record.click();
  await opener.click();
  await at(page, 'source');
  if (kind === 'prompt') return;
  if (kind === 'skill') await panel(page).locator('[data-distill-skill-name]').fill('code-review');
  await panel(page).locator('[data-distill-save]').click();
  await page.locator('dialog[data-side-panel] [data-flow-step]:not([data-flow-step="source"])').waitFor();
};
async function openSkills(page, t) {
  await openPage(page, t, '资料库');
  await page.getByRole('tab', { name: 'Skill', exact: true }).click();
}

export const flowScenes = [
  { name: 'flows-team', title: '团队 · 指挥室总览', install: installTeam, run: openTeam },
  { name: 'flows-team-board', title: '团队 · 四列看板', install: installTeam, run: async (page, t) => {
    await openTeam(page, t);
    await page.locator('[data-team-tab="board"]').click();
    await page.locator('[data-team-kanban]').waitFor();
  } },
  { name: 'flows-team-graph', title: '团队 · 关系图与详情', install: installTeam, run: async (page, t) => {
    await openTeam(page, t);
    await page.locator('[data-team-tab="graph"]').click();
    await page.locator('[data-graph-node="b"]').waitFor();
    await page.locator('[data-graph-node="b"]').click();
    await page.locator('[data-team-task-detail="b"]').waitFor();
  } },
  { name: 'flows-team-changes', title: '团队 · 全队变更与并排差异', install: installTeam, run: async (page, t) => {
    await openTeam(page, t);
    await page.locator('[data-team-tab="changes"]').click();
    await page.locator('[data-team-change-file="src/search.ts"]').click();
    await page.locator('[data-team-changes]').getByText('normalized').first().waitFor();
  } },
  { name: 'flows-team-inspector', title: '团队 · 右侧实时检查器', install: installTeam, run: async (page, t) => {
    await openTeam(page, t);
    await page.locator('[data-team-preview-member="m1"]').click();
    await page.locator('[data-team-member-inspector="m1"]').waitFor();
  } },
  { name: 'flows-team-interrupted', title: '团队 · 重启待恢复态', install: (page, ctx) => installTeam(page, ctx, { interrupted: true }), run: async (page, t) => {
    await openTeam(page, t);
    await page.locator('[data-team-waits="interrupted"]').waitFor();
    await page.locator('[data-team-recover]').waitFor();
  } },
  { name: 'flows-team-new', title: '新建团队', install: (page, ctx) => workbench(page, ctx, { conversations: (mocks) => [talk(mocks, 'solo', say(ctx.locale, '单独的会话', 'A session by itself'), 'Hello')] }), run: async (page, t, { locale, mocks }) => {
    await openWorkbench(page, t);
    await page.locator('[data-tool="more"]').click();
    await mocks.clickWorkbenchMenuItem(page, t('新建团队'));
    await page.locator('[data-team-goal-input]').fill(say(locale, '为记录页加入全文检索', 'Add full-text search to the records'));
    await page.locator('[data-team-plan]').waitFor();
    await page.locator('[data-team-member-more="0"]').click();
    await page.locator('[data-team-member-role="0"]').waitFor();
  } },
  { name: 'flows-compare', title: '对比 · 三个候选', install: installCompare, run: openCompare },
  { name: 'flows-compare-adopted', title: '对比 · 采用后紧凑收尾条', install: installCompare, run: async (page, t) => {
    await openCompare(page, t);
    await page.locator('[data-compare-adopt="a"]').click();
    await page.locator('[data-compare-adopted-chain]').waitFor();
    await page.locator('[data-compare-cleanup-open]').waitFor();
  } },
  { name: 'flows-compare-finish', title: '对比 · 采用后清理抽屉', install: installCompare, run: async (page, t) => {
    await openCompare(page, t);
    await page.locator('[data-compare-adopt="a"]').click();
    await page.locator('[data-compare-cleanup-open]').click();
    await page.locator('[data-compare-confirm-dirty]').first().waitFor();
  } },
  { name: 'flows-inbox', title: '收件箱 · 待处理请求', run: async (page, t) => {
    await openWorkbench(page, t);
    await page.locator('[data-inbox-trigger]').first().click();
    await page.locator('[data-inbox-request="one"]').waitFor();
  }, install: (page, ctx) => workbench(page, ctx, { conversations: (mocks) => [
    talk(mocks, 'front', say(ctx.locale, '当前会话', 'Current session'), 'Hello'),
    mocks.snapshot({ id: 'back', state: 'waiting_permission', info: { title: say(ctx.locale, '整理发布说明', 'Release notes'), updatedAt: null, usage: null }, pending: ['one', 'two'], timeline: [request(mocks, 'one', { command: 'npm run check' }), request(mocks, 'two', { command: ['deploy', '--token', 'canary-secret'], cwd: '/workspace' })] }),
  ] }) },
  { name: 'flows-diagnostics', title: '诊断 · 需要修复', install: installDoctor, run: async (page, t) => {
    await openPage(page, t, '工具');
    await page.locator('[data-tool-diagnostics]').click();
    await page.locator('[data-doctor-progress="done"]').waitFor({ state: 'attached' });
  } },
  { name: 'flows-guide', title: '首次使用引导', install: installGuide, run: async (page, t) => {
    await openPage(page, t, '首页');
    await page.getByRole('region', { name: t('首次使用引导') }).waitFor();
  } },
  ...[['prompt', '提示词'], ['memory', '记忆'], ['skill', 'Skill']].map(([kind, title]) => ({ name: `flows-distill-${kind}`, title: `提炼为${title}`, install: installFlows, run: distill(kind) })),
  { name: 'flows-memory-copy', title: '记忆复制 · 冲突差异', install: installFlows, run: async (page, t) => {
    await openCli(page, 'Codex', t);
    await page.getByRole('tab', { name: t('记忆'), exact: true }).click();
    await page.locator('[data-entry-id="release-ritual"]').click();
    await page.locator('[data-memory-copy-cli]').click();
    await panel(page).getByRole('button', { name: t('复制写入') }).click();
    await page.locator('dialog[data-side-panel] [data-write-preview]').waitFor();
  } },
  { name: 'flows-skill-remote', title: '远程 Skill · 批量预览', install: installFlows, run: async (page, t) => {
    await flow(page, 'state.fail["preview:api-guide"] = "HTTP 502"');
    await openSkills(page, t);
    await page.getByRole('button', { name: t('从 GitHub / 公共目录导入'), exact: true }).first().click();
    await panel(page).getByPlaceholder(/owner\/repo/).fill('org/skills');
    await panel(page).getByRole('button', { name: t('扫描仓库') }).click();
    await panel(page).getByRole('button', { name: t('全选') }).click();
    await panel(page).getByRole('button', { name: /\(3\)/ }).click();
    await at(page, 'preview');
  } },
  { name: 'flows-mcp-probe', title: 'MCP 批量探测 · 结果', install: installFlows, run: async (page, t) => {
    await flow(page, 'state.fail["probe:issues"] = "HTTP 502"');
    await openCli(page, 'Codex', t);
    await page.getByRole('tab', { name: 'MCP', exact: true }).click();
    await page.getByRole('button', { name: t('批量探测连接') }).click();
    await panel(page).getByRole('button', { name: t('开始探测 ({{count}})', { count: 2 }) }).click();
    await at(page, 'result');
    await panel(page).locator('[data-mcp-probe-row="issues"]').getByText('HTTP 502').waitFor();
  } },
  { name: 'flows-skill-updates', title: '上游更新 · 检查结果', install: installFlows, run: async (page, t) => {
    await openSkills(page, t);
    await page.getByRole('button', { name: t('检查上游更新') }).click();
    await panel(page).locator('[data-skill-update="pdf-tools"] button').waitFor();
  } },
];

export async function runFlowsCapture({ browser, url, out, themes = ['light', 'dark'], widths = [1360], full = false, only = '', jobs = 3, locale = 'zh', invocation = 'node scripts/capture-flows.mjs' }) {
  const language = captureLanguage(locale);
  const t = await captureText(language);
  const mocks = await loadMocks();
  fs.mkdirSync(out, { recursive: true });
  const prune = previousCaptureCleanup(out, 'capture-flows-manifest.json');
  const shots = [];
  const failures = [];
  await runPool(planTasks(flowScenes, { themes, widths, full, only }), jobs, async ({ scene, theme, width, shotName }) => {
    const file = `${shotName}${localeSuffix(language)}.png`;
    const shot = { name: scene.name, title: scene.title, file, theme, width, locale: language, density: null, pageErrors: [], overflow: false, actionError: null };
    const fail = (type, detail) => failures.push({ type, name: scene.name, theme, width, ...detail });
    let page = null;
    try {
      page = await browser.newPage({ viewport: captureViewport(width, 900), locale: browserLocale(language), colorScheme: theme, reducedMotion: 'reduce' });
      page.setDefaultTimeout(20000);
      page.on('pageerror', (error) => shot.pageErrors.push(error.message));
      const ctx = { theme, locale: language, mocks };
      await scene.install(page, ctx);
      await page.goto(url);
      await scene.run(page, t, ctx);
      await settleCapture(page);
      const shown = await page.evaluate(() => ({ theme: document.documentElement.dataset.theme, density: document.documentElement.dataset.density, language: document.documentElement.lang }));
      shot.density = shown.density;
      if (shown.theme !== theme || !shown.language.startsWith(language)) fail('scenario', { message: `shown as ${shown.theme} ${shown.language}` });
      const over = await page.evaluate(findOverflow);
      shot.overflow = over.length > 0;
      await page.screenshot({ path: path.join(out, file), animations: 'disabled' });
      shots.push(shot);
      if (shot.pageErrors.length) fail('pageerror', { message: shot.pageErrors[0] });
      if (shot.overflow) fail('overflow', { over });
    } catch (error) {
      shot.actionError = String(error?.message ?? error).split('\n').slice(0, 3).join(' ');
      await page?.screenshot({ path: path.join(out, `failed-${file}`) }).catch(() => {});
      fail('scenario', { message: shot.actionError });
    } finally { await page?.close().catch(() => {}); }
  });
  return writeGallery(out, {
    title: '团队、对比与流程面板', manifestName: 'capture-flows-manifest.json', invocation, shots, failures, prune: only ? null : prune, locale: language,
    description: '团队、建队、关系图、对比、收件箱、诊断、首次引导，以及侧边面板的各个流程。合成 IPC。',
  });
}

if (isMainModule(import.meta.url)) {
  const argv = process.argv.slice(2);
  const parsed = parseCaptureArgs(argv);
  if (parsed.list) { console.log(flowScenes.map((scene) => scene.name).join('\n')); process.exit(0); }
  const out = path.resolve(process.env.CLIORA_CAPTURE_OUT ?? path.join(root, 'docs/verification/ui-flows'));
  let server = null;
  let browser = null;
  const stop = () => { void browser?.close().catch(() => {}); void server?.close().catch(() => {}); };
  process.once('SIGINT', stop);
  process.once('SIGTERM', stop);
  try {
    server = await startPreview(root);
    browser = fixDensity(await chromium.launch(), resolveCaptureDensity(argv));
    for (const locale of resolveCaptureLocales(argv)) {
      const manifest = await runFlowsCapture({ browser, url: server.url, out: localeOut(out, locale), ...parsed, locale, invocation: ['node', 'scripts/capture-flows.mjs', ...argv].join(' ') });
      console.log(JSON.stringify({ out: localeOut(out, locale), locale, imageCount: manifest.imageCount, failures: manifest.failures }, null, 2));
      if (!manifest.success) process.exitCode = 1;
    }
  } finally {
    await browser?.close().catch(() => {});
    await server?.close().catch(() => {});
  }
}
