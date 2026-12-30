/**
 * Synthetic data behind the feedback scenes (scripts/capture-feedback.mjs). It keeps the counts,
 * states and approximate text lengths of the seven reported screenshots. Repository, project and
 * session names, message text, paths, ids, hosts and the ticket are invented; only CLI, model and
 * package-manager output, versions and interface text are the products' own.
 *
 * The functions named `redesign*` belong to the ten scenes of the second round (2026-12-24). They
 * only reproduce the counts, states and text lengths the requirement names; all text is invented.
 */
export const FEEDBACK_NOW = '2026-12-23T17:17:00+08:00';
export const TICKET = 'DEMOPROJ-20418';
const NOW = Date.parse(FEEDBACK_NOW);
const HOME = '/Users/demouser/project';
const CORE = `${HOME}/core`;
const HOST = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const MINUTE = 60_000;

const repositoryNames = () => {
  const domains = ['pos', 'erp', 'cms', 'hrm', 'pim', 'bpm'];
  const parts = ['catalog', 'supplier', 'core-lib', 'price-center', 'membership', 'export-job', 'webhook', 'coupon-service', 'calendar'];
  const services = domains.flatMap((domain) => parts.map((part) => `ax-be-${domain}-${part}`)).slice(0, 53);
  return [
    '2.0-handbook-doc', 'abc-batch-loader',
    ...['dashboard-elements', 'templates', 'token-service', 'scheduler', 'img-cdn', 'ocr', 'mail-sender'].map((name) => `ax-commerce-${name}`),
    ...['auth', 'cache', 'excel', 'message', 'storage'].map((name) => `ax-plugin-${name}`),
    ...services,
    ...['admin', 'app', 'checkout', 'theme', 'job', 'mobile', 'open-api', 'web'].map((name) => `lumo-${name}`),
    ...['portal', 'report', 'sync'].map((name) => `north-${name}`),
    'ledger-docs', 'ledger-web', 'squad-docs', 'squad-notebook', 'meadow-api', 'meadow-web', 'juniper-api', 'juniper-web',
    'billing-console', 'capacity-planner', 'data-dictionary', 'device-bridge', 'edge-proxy', 'form-designer', 'geo-service', 'id-generator',
    'job-runner', 'knowledge-base', 'label-printer', 'monitor-agent', 'pdf-render',
  ];
};

/** 99 repositories of one shared project: one with two worktrees, six with a known last use. */
export function feedbackHome() {
  const names = repositoryNames();
  const outside = new Set(['squad-docs', 'squad-notebook']);
  const recent = new Map([[3, 12], [10, 47], [15, 180], [22, 1_500], [40, 4_300], [70, 20_000]]);
  const master = new Set([0, 1, 7]);
  const repositories = names.map((name, index) => {
    const path = outside.has(name) ? `${HOME}/${name}` : `${HOME}/mainline/${name}`;
    const branch = master.has(index) ? 'master' : 'develop';
    const worktrees = [{ name, branch, path, current: true }];
    if (index === 0) worktrees.push({ name: `${name}-review`, branch: 'feature/review', path: `${path}-review`, current: false });
    return {
      id: `repo-${index}`, name, favorite: false,
      locations: [{ id: `location-${index}`, hostId: HOST, path, projectId: recent.has(index) ? `backed-${index}` : null, targetId: null, available: true, kind: 'repository', reason: null, worktrees }],
    };
  });
  const workspace = (id, name, repos) => ({ id, name, revision: 3, manifestPath: `${HOME}/${id}.dev-workspace.json`, manifestRevision: 3, error: null, repositories: repos });
  const small = (id) => ({ id: `${id}-repo`, name: `${id}-api`, favorite: false, locations: [{ id: `${id}-location`, hostId: HOST, path: `${HOME}/${id}/api`, projectId: null, targetId: null, available: true, kind: 'repository', reason: null, worktrees: [{ name: 'main', branch: 'main', path: `${HOME}/${id}/api`, current: true }] }] });
  const project = (id, name, path, minutes, extra = {}) => ({ id, name, path, available: true, preferredTool: 'claude_code', lastOpened: Math.floor((NOW - minutes * MINUTE) / 1000), modelOverrides: {}, selectedProfiles: {}, appliedProfiles: {}, reapplyProfiles: {}, ...extra });
  return {
    workspaces: [workspace('lumo', '示例组', repositories), workspace('tools', '研发工具', [small('tools')]), workspace('docs', '文档站点', [small('docs')])],
    projects: [
      project('core', 'core', CORE, 10),
      ...[...recent].map(([index, minutes]) => project(`backed-${index}`, names[index], repositories[index].locations[0].path, minutes, { workspaceBacked: true })),
    ],
  };
}

/** Three configurations: an outdated quota, an exceeded one (100.3%), and the one in use without a quota. */
export function feedbackTools() {
  const host = 'https://demo1.test';
  const profile = (id, name, model) => ({ id, tool: 'claude_code', name, version: 1, revision: `r-${id}`, inheritCommon: false, files: {}, suppressed: {}, nativeCredentials: {}, authentication: { kind: 'api_key' }, connection: { providerId: 'custom', interfaceFormat: 'anthropic_messages', baseUrl: host, model, secretRef: `synthetic-${id}`, authEnvVar: null } });
  const profiles = [profile('glm', 'glm', 'glm-5.4[1m]'), profile('claude', 'claude', 'claude-opus-5-5'), profile('design', 'claude-设计组', 'claude-opus-5-5')];
  const metric = (id, total, remaining, resetsAt) => ({ id: `sub2api-plan-${id}`, label: `Key 所属套餐 · ${id}`, subject: 'plan', subjectId: null, unit: { kind: 'currency', code: 'USD' }, used: Number((total - remaining).toFixed(4)), remaining, total, sourcePercent: null, unlimited: false, expiresAt: '2027-09-07T00:21:04+08:00', neverExpires: false, window: { durationSeconds: id === 'daily' ? 86400 : 604800, resetsAt, recovery: 'fixed' }, missingReason: null });
  const readings = {
    glm: { measuredAt: '2026-11-23T14:42:00+08:00', metrics: [metric('daily', 120, 116.318, null), metric('weekly', 600, 481.7364, '2026-11-30T00:00:00+08:00')] },
    claude: { measuredAt: '2026-12-23T17:15:00+08:00', metrics: [metric('daily', 120, -0.3612, null), metric('weekly', 600, 478.6035, '2026-12-29T11:00:00+08:00')] },
  };
  const queries = Object.keys(readings).map((id) => ({ id: `quota-${id}`, version: 1, generation: 1, credentials: [], config: { schemaVersion: 1, label: 'Sub2API · Key 可见额度', site: host, identity: { profileId: id, accountId: null, contextId: null, subject: 'plan', subjectId: null }, program: { kind: 'builtin', provider: 'sub2api', templateVersion: 1 }, parameters: {}, targets: [], enabled: true, refreshIntervalSeconds: 0 } }));
  const caches = queries.map((query) => {
    const { measuredAt, metrics } = readings[query.config.identity.profileId];
    return { queryId: query.id, generation: 1, success: { execution: { kind: 'saved', queryId: query.id, generation: 1, identity: query.config.identity }, source: 'builtin:sub2api:1', attemptedAt: measuredAt, measuredAt, result: { schemaVersion: 1, status: 'success', metrics, errors: [] } }, attemptedAt: measuredAt, errors: [], nextAllowedAt: 0, nextAutoAt: 0, failures: 0, authPaused: false, refreshing: false };
  });
  const bridge = '@example/claude-code-acp';
  return {
    queries, caches,
    versions: { cli: '2.1.355', cliLatest: '2.1.357', bridge: '0.119.0', bridgeLatest: '0.119.2' },
    output: 'npm warn install-scripts .npmrc allow-scripts setting is being ignored because --allow-scripts was passed on the command line\n',
    acp: { state: 'supported', evidence: 'interactive', reason: '', entry: { executable: 'claude-code-acp', args: [], origin: 'bridge', dependency: { name: bridge, installer: 'npm', installHint: `npm install -g ${bridge}`, helpUrl: 'https://example.test/acp' }, environment: { set: [], bindInstallation: [], remove: [] }, versionRangeReason: '', capabilities: { session: true, authorization: true, cancel: true, resume: true }, rejectsSystemProgram: false } },
    workspace: {
      probe: { tool: 'claude_code', latestVersionSupported: true, selectedPath: '/opt/homebrew/bin/claude', installations: [{ path: '/opt/homebrew/bin/claude', version: '2.1.355', status: 'available', source: 'npm_shim', detail: null }], nativeFiles: [{ role: 'settings', path: '/Users/demouser/.claude/settings.json', format: 'json', writable: true, reason: null, sensitive: false }], nativeWrites: { state: 'supported', reason: '' }, interfaceFormats: ['anthropic_messages'], providerPresets: [], dependencies: [], installUrl: 'https://example.test/install', upgradeHint: '', installCommand: 'npm install -g claude', npmInstallCommand: 'npm install -g claude', upgradeCommand: 'npm install -g claude@latest', connectionPolicy: { apiKey: { state: 'writable', reason: '' }, providerAddress: { state: 'configurable', reason: '' }, projection: 'single_connection' } },
      profiles, common: null, snapshots: [{ role: 'settings', text: '{}', fingerprint: 'fp', error: null }], recoveryNeeded: [], customPath: null, effectiveContextId: 'ctx', appliedFileState: 'match',
      binding: { scopeKey: 'global', tool: 'claude_code', profileId: 'design', profileVersion: 1, appliedProfileAvailable: true, appliedSummary: { profileVersion: 1, profileRevision: 'r-design', authentication: { kind: 'api_key' }, contextId: null, providerId: 'custom', baseUrl: host, model: 'claude-opus-5-5' }, commonVersion: null, commonRevision: null, managed: {} },
    },
  };
}

/** 644 sessions, three of them matching the ticket; the first cannot resume because its CLI is not confirmed. */
export function feedbackRecords() {
  const session = (id, toolId, title, minutes, messageCount, extra = {}) => ({ id, nativeId: `01b7c3d4-5e6f-7a81-92b3-${id.padStart(12, '0')}`, toolId, title, cwd: CORE, model: toolId === 'codex' ? 'gpt-6.3-astra' : 'claude-opus-5-5', projectId: null, startedAt: NOW - (minutes + 14) * MINUTE, updatedAt: NOW - minutes * MINUTE, favorite: false, partial: false, stale: false, messageCount, usageCount: 2, ...extra });
  const hits = [
    session('hit1', 'codex', '整理 Claude 笔记', 5, 13),
    session('hit2', 'codex', 'Changelog check', 5, 7, { partial: true }),
    session('hit3', 'claude_code', 'Wiki 页面', 14, 77, { partial: true }),
  ];
  const rest = Array.from({ length: 641 }, (_, index) => session(`row${index}`, index % 3 ? 'claude_code' : 'codex', `历史会话 ${String(index + 1).padStart(3, '0')}`, 60 + index * 95, 4 + index % 40));
  const at = (minute) => NOW - 19 * MINUTE + minute * 1000;
  const texts = [
    ['user', `<environment_context>\n  <cwd>${CORE}</cwd>\n  <shell>zsh</shell>\n</environment_context>`, 'environment_context'],
    ['user', `cd -- '${CORE}' && exec '/opt/homebrew/bin/claude' '--resume' '7d1e5a90-3b2c-4f68-a1d7-5c9e0b4f2a63' '--dangerously-skip-permissions' 按这份笔记往下写`],
    ['assistant', `我会先查看 ${TICKET} 的活动说明和上一次排版意见，再接着整理宣传手册。\n\n1. 对照目录结构与两份旧手册的内容。\n2. 仅调整已经标出的几个章节。\n3. 改完手册以后重新发出预览。`],
    ['user', '可以，暂时不要改动封面图。'],
    ['assistant', '目前已经整理完 2/5，封面图没有改动。接下来补充手册里的联系方式与索引页面。'],
    ...Array.from({ length: 8 }, (_, index) => [index % 2 ? 'assistant' : 'user', index % 2 ? '已更新手册并记下来源。' : '整理下一页。']),
  ];
  return {
    sessions: [...hits, ...rest], hits: hits.map((item) => item.id),
    messages: texts.map(([role, text, kind], index) => ({ id: `m${index}`, role, text, kind: kind ?? 'conversation', timestamp: at(index * 20), timestampSource: 'native' })),
    // Same IPC error as the host; the stage names the tool step for a client that reads it.
    resumeError: { message: 'CLI 未确认安装，请在工具页检查安装路径', action: '检查工具版本、原生文件和作用范围后重试；原配置不会自动清空。', launch_stage: 'tool' },
  };
}

const message = (id, role, text, turnId) => ({ kind: 'message', id, role, text, truncated: false, turnId, subagent: null });
const tool = (callId, title, toolKind, turnId, extra = {}) => ({ kind: 'tool', id: `tool:${callId}`, callId, title, toolKind, status: 'completed', content: [], locations: [], rawInput: null, turnId, subagent: null, permission: null, ...extra });
const end = (turnId) => ({ kind: 'turn', id: `${turnId}-end`, turnId, reason: 'end_turn' });

/** Two turns of 14 and 8 steps; the last step is a long command that failed with exit code 1. */
export function feedbackSteps() {
  const command = (suffix) => `cd doc/${TICKET} && ${suffix}`;
  const failed = [
    `cd doc/${TICKET}; export src=content-base/publications/${TICKET}`, 'kt=~/.claude/plugins/cache/demo-marketplace/kits/1.8.3/skills',
    'libs=trees/mainline/ax-be-pos-panel-libs', 'sup=trees/mainline/ax-be-pos-supplier', 'cald=trees/mainline/ax-be-pos-calendar',
    'python3 $kt/book-linter/scripts/validate_book.py --publication $src --tree $libs --tree $sup --tree $cald --strict',
  ].join(' ');
  const first = Array.from({ length: 14 }, (_, index) => index % 3 === 1
    ? message(`a${index}`, 'thought', 'Reading the manuscript and the current index', 'turn-1')
    : tool(`a${index}`, command(`sed -n '${index * 40 + 1},${index * 40 + 40}p' book.md`), 'execute', 'turn-1'));
  return {
    timeline: [
      message('u1', 'user', `读取 ${TICKET} 的手稿和排版目录。`, 'turn-1'), ...first, message('r1', 'agent', '已读取手稿与目录，进度为 2/5。', 'turn-1'), end('turn-1'),
      message('u2', 'user', '按标出的意见调整手册，再运行一次校验。', 'turn-2'),
      tool('b0', command('git status --short'), 'execute', 'turn-2'),
      message('b1', 'thought', 'Checking the layout outline for the revised book', 'turn-2'),
      tool('b2', command('shasum -a 256 book.md'), 'execute', 'turn-2'), tool('b3', command('git diff --stat'), 'execute', 'turn-2'),
      message('b4', 'thought', 'Comparing page totals', 'turn-2'), tool('b5', command('cat drafts/book-linter-1.md'), 'execute', 'turn-2'),
      message('b6', 'thought', 'Collecting newest tags across the three sources', 'turn-2'),
      tool('b7', failed, 'execute', 'turn-2', { status: 'failed', rawInput: JSON.stringify({ command: failed }), content: [{ type: 'terminal', terminalId: 'term-failed' }] }),
      message('r2', 'agent', '手册校验失败：`book.md` 缺少索引页面，退出码 1。', 'turn-2'), end('turn-2'),
    ],
    terminals: [{ terminalId: 'term-failed', command: failed, cwd: CORE, output: 'book.md: missing section "Index"\n1 error\n', truncated: false, exitStatus: { exitCode: 1, signal: null }, released: true, subagent: null, agentOwned: false }],
  };
}

/** 12 changed files with long absolute paths outside the session directory, and 3 in the Git worktree. */
export function feedbackChanges() {
  const root = `${HOME}/inkco-poster-packaging-0917`;
  const supplier = `${root}/ax-be-pos-supplier`;
  const notes = `${supplier}/docs/squad-notebook/2026-11-18-poster-packaging-v3`;
  const java = `${supplier}/ax-be-pos-supplier-service/src/main/java/com/inkco/pos/supplier/service`;
  const files = [
    `${supplier}/docs/squad-notebook/2026-11-18-poster-packaging/01-preparation.md`, `${supplier}/docs/squad-notebook/2026-11-18-poster-packaging/02-proposal.md`,
    `${root}/ax-be-pos-supplier/docs/publications/2026-11-18-海报包装流程-0917.md`, `${notes}/02-proposal.md`, `${notes}/03-printing-steps.md`,
    `${java}/impl/MenuPosterServiceImpl.java`, `${root}/ax-be-pos-core-lib/sql/2026-11-18-poster-layout-batch.sql`, `${java}/support/BaseSupplierPrinterLayoutSupport.java`,
    `${notes}/task-logs/P2-log.md`, `${root}/ax-be-pos-core-lib/docs/05-print_main-A2-template-preview-contract-notes.md`,
    `${supplier}/ax-be-pos-supplier-service/src/test/java/com/inkco/pos/supplier/service/MenuPosterServiceImplTest.java`, `${supplier}/ax-be-pos-supplier-api/src/main/resources/application-poster-packaging.yml`,
  ];
  const diff = (index) => ({ oldText: 'line 1\nline 2\n', newText: `line 1\n${Array.from({ length: 3 + index * 7 }, (_, line) => `added ${line}`).join('\n')}\n` });
  return {
    files,
    timeline: [
      message('u1', 'user', '完成海报包装流程的提案、步骤和首个排版任务。', 'turn-1'),
      ...files.map((path, index) => tool(`f${index}`, `编辑 ${path.split('/').pop()}`, 'edit', 'turn-1', { locations: [{ path, line: 1 }], content: [{ type: 'diff', path, ...diff(index), truncated: false }] })),
      message('r1', 'agent', '提案、步骤和首个任务均已更新，共修改 12 个文件。', 'turn-1'), end('turn-1'),
    ],
    terminals: [],
    worktree: { available: true, reason: null, branch: 'feature/poster-packaging', truncated: false, files: ['docs/book.md', 'src/main/resources/application.yml', 'docs/publications/2026-11-18-poster-packaging.md'].map((path, index) => ({ path, oldPath: null, status: 'modify', staged: false, unstaged: true, additions: 4 + index, deletions: index })) },
  };
}

/** The reported rail: five projects, eight sessions on screen and three archived. `mixed` adds states that need a person. */
export function feedbackWorkbench(mixed = false) {
  const at = (minutes) => NOW - minutes * MINUTE;
  const project = (id, path = `${HOME}/mainline/${id}`) => ({ id, name: id, path, available: true, preferredTool: 'codex', lastOpened: 1, modelOverrides: {}, selectedProfiles: {}, appliedProfiles: {}, reapplyProfiles: {} });
  const projects = [project('ax-be-pos-catalog'), project('ax-be-pos-supplier'), project('ax-be-lumo-checkout'), project('ax-be-pos-core-lib'), project('core', CORE), ...(mixed ? [project('maple-portal')] : [])];
  const pathOf = (id) => projects.find((item) => item.id === id).path;
  const chat = (id, projectId, title, state = 'ready', toolId = 'codex', directory = pathOf(projectId)) => ({ id, projectId, title, state, toolId, directory, minutes: 90 });
  const terminal = (id, projectId, title, minutes, extra = {}) => ({ title, working: false, session: { id, toolId: 'codex', projectId, directory: pathOf(projectId), mode: 'yolo', running: true, exitCode: null, startedAt: at(minutes), ...extra } });
  const chats = [
    chat('c1', 'ax-be-pos-catalog', '整理商品及供应商目录更新说明'), chat('c2', 'ax-be-pos-supplier', 'UI-KT按钮颜色搭配建议'),
    chat('c3', 'ax-be-pos-supplier', 'gallery图片懒加载与缓存', 'running', 'claude_code', `${pathOf('ax-be-pos-supplier')}-海报`),
    chat('c4', 'ax-be-lumo-checkout', '补充结账页帮助文案'), chat('c5', 'ax-be-pos-core-lib', '拆分日历组件并补充键盘操作使用说明'),
    ...(mixed ? [chat('c6', 'maple-portal', '补齐门户登录回归用例', 'waiting_permission'), chat('c7', 'ax-be-lumo-checkout', '核对结算接口的幂等处理', 'waiting_permission', 'claude_code'), chat('c8', 'maple-portal', '迁移旧报表脚本', 'failed')] : []),
  ];
  const terminals = [
    terminal('t1', 'ax-be-pos-supplier', '优化拖拽排序动画效果', 28, { directory: `${pathOf('ax-be-pos-supplier')}-画册` }),
    { ...terminal('t2', 'core', '整理 Claude 笔记', 1), working: true }, { ...terminal('t3', 'core', '整理 Claude 笔记索引', 0.25), working: true },
    ...[1, 2, 3].map((index) => terminal(`old${index}`, 'core', `已归档会话 ${index}`, 600 + index)),
    ...(mixed ? [terminal('t4', 'maple-portal', '构建门户前端', 40, { running: false, exitCode: 0 })] : []),
  ];
  const line = (text = '') => `${text}\r\n`;
  const transcript = [
    line('\u001b[2m›\u001b[0m 按顺序往下做'), line(), line('  \u001b[1;31m等待确认\u001b[0m：Codex 未安装 KITS 插件，排版目录暂时不能自动生成封面图。已整理 2/5，尚未改动正文。'), line(),
    line(`  预览文件：\u001b[32mdoc/${TICKET}/drafts/book-linter-1.md:1\u001b[0m`), line(), line('  可以安装插件后重开 Codex 会话，再按目录顺序生成：'), line(), line('  \u001b[34mcodex\u001b[0m plugin add kits@demo-marketplace'), line(), line('\u001b[2m›\u001b[0m 好的'), line(),
    line('↳ \u001b[2mHook · 本会话已加载 kits 排版素材工具箱。\u001b[0m'), line(), line('• 我接着整理宣传手册。后续文案按 A4 双栏版式来写。'), line('    \u001b[2m▸ Ran 2 commands\u001b[0m'), line(),
    line('• 本次仅调整已经标出的章节。参考了目录结构、旧版手册、配色说明和两份样张。'), line('    \u001b[2m▸ Ran 2 commands\u001b[0m'), line(), line('• \u001b[2mChecking generated footer layout\u001b[0m'), line(), line('› Ask Codex to do anything'), line(),
  ].join('');
  const supplier = pathOf('ax-be-pos-supplier');
  const gitRoots = Object.fromEntries(['海报', '画册'].map((name) => [`${supplier}-${name}`, { mainCheckout: supplier, repository: 'ax-be-pos-supplier', branch: name, commit: null, worktree: `ax-be-pos-supplier-${name}`, isWorktree: true }]));
  const order = ['c1', 't1', 'c2', 'c3', 'c4', 'c7', 'c5', 't2', 't3', 'c6', 'c8', 't4', 'old1', 'old2', 'old3'];
  return { projects, chats, terminals, gitRoots, order, archived: ['old1', 'old2', 'old3'], selected: 't2', transcript };
}

const railProjects = ['aurora-console', 'harbor-gateway', 'willow-handbook', 'pebble-mobile', 'quartz-reports'];

/** One waiting question, asked the way an agent asks it: a form in the conversation. */
const question = (id) => ({
  kind: 'elicitation', id: `elicit-${id}`, message: '导出文件保留多久？', toolCallId: null, decision: 'pending', requestId: `${id}-question`, turnId: 'turn-1', subagent: null,
  requestedSchema: { type: 'object', required: ['days'], properties: { days: { type: 'string', title: '保留时间', oneOf: [{ const: '7', title: '7 天' }, { const: '30', title: '30 天' }] } } },
});

/**
 * The second round's rail: 13, 14 or 15 live sessions in five projects. Exactly one waits for an
 * answer (`c3`) and three are producing output (`c2`, `c6`, `t2`); every other one is idle.
 */
export function redesignRail(count = 13) {
  const pathOf = (id) => `${HOME}/${id}`;
  const projects = railProjects.map((id) => ({ id, name: id, path: pathOf(id), available: true, preferredTool: 'codex', lastOpened: 1, modelOverrides: {}, selectedProfiles: {}, appliedProfiles: {}, reapplyProfiles: {} }));
  const chat = (id, project, toolId, title, state = 'ready', extra = {}) => ({ id, projectId: railProjects[project], title, state, toolId, directory: pathOf(railProjects[project]), ...extra });
  const terminal = (id, project, toolId, title, minutes, extra = {}) => ({ title, working: false, session: { id, toolId, projectId: railProjects[project], directory: pathOf(railProjects[project]), mode: 'normal', running: true, exitCode: null, startedAt: NOW - minutes * MINUTE, ...extra } });
  const chats = [
    chat('c1', 0, 'codex', '整理控制台首页的筛选条件', 'ready', { timeline: [
      message('u1', 'user', '把首页的筛选条件整理成一行，窄窗口里收进菜单。', 'turn-1'),
      tool('s1', 'sed -n 1,80p src/pages/Home.tsx', 'read', 'turn-1'), tool('s2', 'npm run test -- home', 'execute', 'turn-1'),
      message('r1', 'agent', '筛选条件已经合并为一行：\n\n- 常用的“状态”和“负责人”始终显示。\n- 其余三项在窗口窄于 900px 时收进“更多”。\n\n首页的 24 条测试全部通过。', 'turn-1'), end('turn-1'),
    ] }),
    chat('c2', 0, 'claude_code', '为导出任务补充进度与取消', 'running'),
    chat('c3', 1, 'claude_code', '核对导出文件的保留策略', 'waiting_permission', { pending: ['c3-question'], timeline: [message('u1', 'user', '核对导出文件的保留策略。', 'turn-1'), question('c3')] }),
    chat('c4', 1, 'codex', '网关超时重试改为指数退避，并补充边界用例'),
    chat('c5', 2, 'codex', '手册目录调整'),
    chat('c6', 3, 'codex', '移动端离线缓存方案', 'running', { directory: `${pathOf(railProjects[3])}-offline` }),
    chat('c7', 4, 'grok', '季度报表的字段说明'),
    chat('c8', 4, 'claude_code', '对账脚本拆分'),
    chat('c9', 2, 'claude_code', '补充手册中的部署章节'), chat('c10', 3, 'codex', '推送通知点击后定位到详情'),
  ].slice(0, 8 + Math.max(0, count - 13));
  const terminals = [
    terminal('t1', 1, 'codex', '排查连接池耗尽', 28), { ...terminal('t2', 2, 'codex', '生成手册插图清单', 3), working: true },
    terminal('t3', 3, 'claude_code', '升级构建工具链', 64), terminal('t4', 4, 'codex', '报表导出性能对比', 190), terminal('t5', 0, 'codex', '清理未使用的图标', 8),
  ];
  const line = (text = '') => `${text}\r\n`;
  const transcript = [line('\u001b[2m›\u001b[0m 继续'), line(), line('• 已读取目录，接下来逐项核对。'), line(), line('• \u001b[2mReading project files\u001b[0m'), line(), line('› Ask Codex to do anything'), line()].join('');
  const offline = `${pathOf(railProjects[3])}-offline`;
  return {
    projects, chats, terminals, archived: [], selected: 'c1', transcript,
    gitRoots: { [offline]: { mainCheckout: pathOf(railProjects[3]), repository: railProjects[3], branch: 'offline', commit: null, worktree: `${railProjects[3]}-offline`, isWorktree: true } },
    order: ['c1', 'c2', 't5', 'c4', 't1', 'c3', 'c5', 't2', 'c9', 't3', 'c6', 'c10', 'c7', 't4', 'c8'],
  };
}

/**
 * Paper white: 18 sessions in three repositories, with every way a session gets its name. Pi titles
 * its window "π - folder" until it names the task: one is named by its record, two only by CLI and branch.
 */
export function paperRail() {
  const base = redesignRail(13);
  const [console_, gateway, handbook] = railProjects.map((id) => ({ id, path: `${HOME}/${id}` }));
  const row = (id, project, toolId, title, minutes, extra = {}) => ({ title, working: false, session: { id, toolId, projectId: project.id, directory: project.path, mode: 'normal', running: true, exitCode: null, startedAt: NOW - minutes * MINUTE }, ...extra });
  const chat = (id, project, toolId, title, state = 'ready', extra = {}) => ({ id, projectId: project.id, title, state, toolId, directory: project.path, ...extra });
  const line = (text = '') => `${text}\r\n`;
  return {
    ...base, toolIds: ['claude_code', 'codex', 'pi'], workspace: redesignTools().workspace, versions: { cli: '2.1.355' },
    projects: base.projects.slice(0, 3),
    chats: [
      chat('c2', console_, 'claude_code', '为导出任务补充进度与取消', 'running'),
      chat('c3', gateway, 'claude_code', '核对导出文件的保留策略', 'waiting_permission', { pending: ['c3-question'], timeline: [message('u1', 'user', '核对导出文件的保留策略。', 'turn-1'), question('c3')] }),
      chat('c4', gateway, 'codex', '网关超时重试改为指数退避，并补充边界用例'),
      chat('c5', handbook, 'codex', '手册目录调整'),
      chat('c9', handbook, 'claude_code', '补充手册中的部署章节'),
    ],
    terminals: [
      row('p1', console_, 'pi', `π - ${console_.id}`, 9), row('p2', gateway, 'pi', `π - ${gateway.id}`, 42), row('p3', gateway, 'pi', `π - ${gateway.id}`, 6), row('p4', handbook, 'pi', `π - 检查失效链接 - ${handbook.id}`, 3, { working: true }),
      row('t1', console_, 'codex', '优化订单导出速度', 12, { working: true }), row('t2', console_, 'codex', '清理未使用的图标', 8), row('t3', console_, 'claude_code', '升级构建工具链', 64), row('t4', console_, 'codex', 'Codex', 130),
      row('t5', gateway, 'codex', '排查连接池耗尽', 28), row('t6', gateway, 'claude_code', '补齐退款接口测试', 190), row('t7', handbook, 'codex', '生成手册插图清单', 3), row('t8', handbook, 'codex', '报表导出性能对比', 75), row('t9', handbook, 'claude_code', '统一术语', 260),
    ],
    recent: [{ id: 'record-p1', toolId: 'pi', nativeId: 'n-p1', title: '把首页筛选条件收进一行', cwd: console_.path, model: null, projectId: console_.id, startedAt: NOW - 8 * MINUTE, updatedAt: NOW - MINUTE, favorite: false, partial: false, stale: false, messageCount: 4, usageCount: 0 }, ...redesignRecords().sessions.slice(0, 40)],
    gitRoots: Object.fromEntries([console_, gateway, handbook].map((project) => [project.path, { mainCheckout: project.path, repository: project.id, branch: 'main', commit: null, worktree: null, isWorktree: false }])),
    selected: 't1',
    order: ['t1', 'c2', 'p1', 't2', 't3', 't4', 'c3', 'c4', 'p2', 'p3', 't5', 't6', 'p4', 'c5', 'c9', 't7', 't8', 't9'],
    transcript: [
      line('\u001b[2m›\u001b[0m 把导出改成流式，别一次把所有订单读进内存'), line(), line('\u001b[32m•\u001b[0m 我先看一下现在的导出流程。'), line('  \u001b[2m读取 src/export.ts, src/orders/query.ts\u001b[0m'), line(),
      line('\u001b[32m•\u001b[0m 问题在 loadAllOrders()：它一次读入全部订单。改为按 500 条游标分页，边查边写。'), line(),
      line('  \u001b[31m- const rows = await loadAllOrders(filter);\u001b[0m'), line('  \u001b[31m- return toCsv(rows);\u001b[0m'), line('  \u001b[32m+ for await (const page of orderPages(filter, 500)) {\u001b[0m'), line('  \u001b[32m+   await out.write(toCsv(page));\u001b[0m'), line('  \u001b[32m+ }\u001b[0m'), line(),
      line('  \u001b[32m✓\u001b[0m 导出 10 万条订单  峰值内存 86 MB'), line(), line('• \u001b[2mRunning npm test -- export\u001b[0m'), line(), line('› Ask Codex to do anything'), line(),
    ].join(''),
  };
}

/** The same sessions with a conversation that has just been opened. */
export function paperNewChat() {
  const base = paperRail();
  return { ...base, chats: [{ id: 'c0', projectId: base.projects[0].id, title: '', state: 'ready', toolId: 'codex', directory: base.projects[0].path, timeline: [] }, ...base.chats], order: ['c0', ...base.order], selected: 'c0' };
}

/** An agent reply of exactly 124 lines, long enough to get the fold button at its end. */
export function redesignReply() {
  const section = (index) => [`## ${index}. ${['目录结构', '构建流程', '缓存策略', '错误处理', '权限检查', '日志格式', '测试范围', '发布步骤', '回滚方案', '后续安排'][index - 1]}`, '', `第 ${index} 部分按现有代码核对，结论如下。`, '', ...Array.from({ length: 6 }, (_, item) => `- 第 ${item + 1} 项：入口、调用方与边界条件一致，无需改动。`), '', '其余内容沿用现有约定。'];
  const lines = ['下面按模块说明核对结果。', '', ...Array.from({ length: 10 }, (_, index) => section(index + 1)).flat(), '', '以上内容均来自当前分支。'].slice(0, 124);
  return { timeline: [message('u1', 'user', '逐个模块说明现状，写完整一些。', 'turn-1'), tool('s1', 'rg --files src', 'search', 'turn-1'), message('long', 'agent', lines.join('\n'), 'turn-1'), end('turn-1')], terminals: [] };
}

/** The running patch: two files, many lines. The title is cut at 1,000 characters as the host does; rawInput is whole. */
export const redesignPatch = [
  "apply_patch <<'PATCH'", '*** Begin Patch', `*** Update File: ${HOME}/aurora-console/src/features/export/ExportPanel.tsx`, '@@ export function ExportPanel()',
  ...Array.from({ length: 14 }, (_, index) => [`-  const legacyStep${index + 1} = readStep(${index + 1});`, `+  const step${index + 1} = useExportStep(${index + 1}, { signal: controller.signal });`]).flat(),
  `*** Update File: ${HOME}/aurora-console/src/features/export/exportQueue.ts`, '@@ export async function drain()', '-  await Promise.all(jobs);', '+  for (const job of jobs) await run(job, signal);', '*** End Patch', 'PATCH',
].join('\n');

/** One live turn of 17 steps, two of them failed; the last is the patch still being applied. */
export function redesignPatchTurn() {
  const failed = new Set([5, 11]);
  const steps = Array.from({ length: 16 }, (_, index) => tool(`p${index}`, index % 2 ? `npm run test -- export-${index}` : `sed -n '${index * 30 + 1},${index * 30 + 30}p' src/features/export/ExportPanel.tsx`, index % 2 ? 'execute' : 'read', 'turn-1', failed.has(index) ? { status: 'failed' } : {}));
  return {
    state: 'running',
    timeline: [
      message('u1', 'user', '让导出任务可以取消，并把队列改成逐个执行。', 'turn-1'), ...steps,
      tool('patch', redesignPatch.slice(0, 1000), 'edit', 'turn-1', { status: 'in_progress', rawInput: JSON.stringify({ command: ['bash', '-lc', redesignPatch] }) }),
    ],
    terminals: [],
  };
}

/** 38 finished turns with different step counts; some have failed steps, and the prompts differ in length. */
export function redesignTurns() {
  const asks = ['核对导出面板的空状态', '把筛选条件写进地址栏，刷新后仍能恢复到同一结果', '修正日期格式', '补充键盘操作', '缩短构建时间，先列出耗时最长的三个步骤再动手', '更新说明文档'];
  const commands = [['read', "sed -n '1,120p' src/features/export/ExportPanel.tsx"], ['search', "rg -n 'useExportStep' src tests"], ['execute', 'npm run test -- export-panel --reporter=dot'], ['edit', '编辑 src/features/export/exportQueue.ts'], ['execute', 'npm run build']];
  const turns = Array.from({ length: 38 }, (_, index) => {
    const id = `turn-${index + 1}`;
    const count = index === 37 ? 9 : 2 + index * 5 % 11;
    return [
      message(`u${index}`, 'user', `${asks[index % asks.length]}（第 ${index + 1} 次）`, id),
      ...Array.from({ length: count }, (_, step) => tool(`t${index}-${step}`, commands[step % commands.length][1], commands[step % commands.length][0], id, step === 2 && index % 9 === 1 ? { status: 'failed' } : {})),
      message(`r${index}`, 'agent', `第 ${index + 1} 轮已完成，结果符合预期。`, id), end(id),
    ];
  });
  return { timeline: turns.flat(), terminals: [] };
}

export const RECORDS_QUERY = '导出';
/** A Codex subagent notification: one whole user message of tag plus JSON. */
export const redesignNotification = `<subagent_notification>\n${JSON.stringify({ agent_path: '/root/export_review', status: { completed: '## 核对结果\n\n导出队列的取消流程**已覆盖**，还有两处需要处理：\n\n1. 取消后没有清理临时文件。\n2. 进度条在失败时停在 99%。\n\n```sh\nnpm run test -- export-queue\n```' } })}\n</subagent_notification>`;

/** 612 sessions, 99 of them hits for the query, in five projects with short and long titles. */
export function redesignRecords() {
  const titles = ['导出面板改版', '为导出任务补充进度、取消与失败重试，并在窄窗口中保持按钮可见', '核对导出文件的保留策略', '导出队列', '排查大文件导出时内存持续增长的问题，附带压测脚本与三次对比结果', '导出字段说明'];
  const session = (id, index, title, minutes = index * 47 + 6) => ({
    id, nativeId: `01c8d4e5-6f70-7b82-93a4-${String(index).padStart(12, '0')}`, toolId: ['codex', 'claude_code', 'codex', 'grok'][index % 4], title, cwd: `${HOME}/${railProjects[index % 5]}`,
    model: index % 4 === 1 ? 'claude-opus-5-5' : 'gpt-6.3-astra', projectId: null, startedAt: NOW - (minutes + 24) * MINUTE, updatedAt: NOW - minutes * MINUTE,
    favorite: index === 4 || index === 58, partial: index % 17 === 6, stale: false, messageCount: 6 + index * 37 % 420, usageCount: 2,
  });
  const hits = Array.from({ length: 99 }, (_, index) => session(`hit${index}`, index, index % 7 === 2 ? '核对文件保留策略' : titles[index % titles.length]));
  // The three newest sessions are no hits, so a list that has not been searched yet is told apart at once.
  const rest = Array.from({ length: 513 }, (_, index) => session(`row${index}`, index + 99, `历史会话 ${String(index + 1).padStart(3, '0')}`, index < 3 ? index + 1 : undefined));
  const at = (seconds) => NOW - 40 * MINUTE + seconds * 1000;
  const paragraph = (index) => `第 ${index} 步完成。已核对入口与调用方，导出队列在取消后会停止读取，并保留已经写入的部分。\n\n- 正常结束：写入完成标记。\n- 用户取消：删除临时文件。\n- 读取失败：保留错误原因，允许重试。`;
  const texts = [
    ['user', '导出任务需要能取消，先说明现在的流程。'],
    ['assistant', '我先读取导出队列和面板的实现。'], ['assistant', '队列目前一次启动全部任务，没有取消入口。'], ['assistant', paragraph(1)],
    ['user', '按这个方案改，并请另一个代理复查。'], ['assistant', '开始修改队列，同时启动复查。'],
    ['user', redesignNotification, 'agent_notification'],
    ['assistant', '复查指出两处问题，我逐个修正。'], ['assistant', paragraph(2)], ['assistant', paragraph(3)],
    ['user', '进度条也一起修。'], ...Array.from({ length: 6 }, (_, index) => ['assistant', paragraph(index + 4)]),
    ['user', '最后跑一遍测试。'], ['assistant', '测试全部通过，共 48 条。'],
  ];
  return {
    sessions: [...hits, ...rest], hits: hits.map((item) => item.id),
    // 0.4.290 has no kind for a notification and shows an unknown one exactly like plain conversation.
    messages: texts.map(([role, text, kind], index) => ({ id: `m${index}`, role, text, kind: kind ?? 'conversation', timestamp: at(index * 45), timestampSource: 'native' })),
    resumeCommand: `cd -- '${HOME}/aurora-console' && codex resume 01c8d4e5-6f70-7b82-93a4-000000000000`,
    launch: { selected: 'workbench', terminals: [{ id: 'workbench', label: '工作台', available: true }], cliMode: 'normal', projectMode: 'normal' },
  };
}

/** Three tools and three configurations; the CLI has one update and the configuration in use a fresh quota. */
export function redesignTools() {
  const base = feedbackTools();
  const names = { glm: '备用套餐', claude: '日常开发', design: '评审专用' };
  const site = 'https://relay.example.test';
  const profiles = base.workspace.profiles.map((profile) => ({ ...profile, name: names[profile.id], connection: { ...profile.connection, baseUrl: site } }));
  const remaining = { glm: [61.5, 402.3], claude: [97.2, 415.8] };
  const caches = base.caches.map((cache) => {
    const id = cache.success.execution.identity.profileId;
    const metrics = cache.success.result.metrics.map((metric, index) => ({ ...metric, label: `套餐 · ${metric.id}`, remaining: remaining[id][index], used: Number((metric.total - remaining[id][index]).toFixed(4)) }));
    return { ...cache, success: { ...cache.success, result: { ...cache.success.result, metrics } } };
  });
  const { workspace } = base;
  return {
    ...base, caches, toolIds: ['claude_code', 'codex', 'grok'],
    queries: base.queries.map((query) => ({ ...query, config: { ...query.config, label: '套餐额度', site } })),
    versions: { ...base.versions, bridge: base.versions.bridgeLatest },
    workspace: { ...workspace, profiles, binding: { ...workspace.binding, profileId: 'claude', appliedSummary: { ...workspace.binding.appliedSummary, profileRevision: 'r-claude', baseUrl: site } } },
  };
}

/** The rail's sessions seen from the home page, with checked tools and a few sessions to resume. */
export function redesignHome() {
  const { sessions } = redesignRecords();
  return { ...redesignRail(14), toolIds: ['claude_code', 'codex', 'grok'], workspace: redesignTools().workspace, recent: sessions.slice(0, 6), versions: { cli: '2.1.355' } };
}

/** Serialized into the page after a base IPC mock: answers the given commands from `data`, passes the rest on. */
export function installFeedbackOverrides({ kind, data, storage = {}, language = 'zh' }) {
  for (const [key, value] of Object.entries({ 'cliora:language': language, 'cliora:remote-target': 'local', ...storage })) localStorage.setItem(key, value);
  const base = window.__TAURI_INTERNALS__.invoke;
  const bootstrap = async (args) => {
    const value = await base('get_bootstrap', args);
    return { ...value, preferences: { ...value.preferences, remote_ssh_enabled: false, ...(data.toolIds ? { managed_tools: data.toolIds } : {}) } };
  };
  // One probe serves every tool; with a chosen tool list only Claude Code is behind its latest version.
  const versionOf = (toolId) => ({ codex: '0.160.0', grok: '1.0.46', pi: '0.99.1' })[toolId] ?? data.versions.cli;
  const workspaceOf = (toolId) => {
    if (!data.toolIds || toolId === 'claude_code') return data.workspace;
    const path = `/opt/homebrew/bin/${toolId}`;
    return { ...data.workspace, profiles: [], binding: null, probe: { ...data.workspace.probe, tool: toolId, selectedPath: path, installations: [{ ...data.workspace.probe.installations[0], path, version: versionOf(toolId) }] } };
  };
  const running = (count) => Array.from({ length: count }, (_, index) => ({ id: `running-${index}`, toolId: 'claude_code', projectId: null, directory: '/Users/demouser/project/core', mode: 'yolo', running: true, exitCode: null, startedAt: Date.now() - index * 60_000 }));
  const answers = {
    home: {
      list_projects: () => data.projects,
      list_business_workspaces: () => data.workspaces,
      list_workspace_session_contexts: () => [],
      list_workbench_sessions: () => running(11),
      get_launch_settings: () => ({ selected: 'workbench', terminals: [{ id: 'workbench', label: '工作台', available: true }], cliMode: 'yolo', projectMode: 'yolo' }),
    },
    tools: {
      list_workbench_sessions: () => running(13),
      list_cli_adapters: async (args) => {
        const listed = await base('list_cli_adapters', args);
        const ids = data.toolIds ?? listed.registered.map((tool) => tool.id);
        const shown = ids.map((id) => listed.registered.find((tool) => tool.id === id));
        return { ...listed, managedIds: data.toolIds ?? listed.managedIds, registered: shown.map((tool) => tool.id === 'claude_code' ? { ...tool, acp: data.acp, management: { accounts: false, mcp: true, skills: true, agents: true, plugins: true, projectPlugins: true, memoryReason: '记忆目录尚未扫描' } } : tool) };
      },
      get_registered_tool_workspace: (args) => workspaceOf(args.toolId),
      get_registered_tool_context: () => ({ effectiveContextId: 'ctx', nativeContextError: null }),
      cli_latest_version: (args) => data.toolIds && args.toolId !== 'claude_code' ? versionOf(args.toolId) : data.versions.cliLatest,
      acp_dependency_probe: () => ({ status: 'installed', packageName: data.acp.entry.dependency.name, executable: 'claude-code-acp', path: '/Users/demouser/.cliora/bridges/claude-code-acp', version: data.versions.bridge, managed: true, obsoletePackage: null, obsoletePath: null, detail: null }),
      acp_dependency_latest_version: () => data.versions.bridgeLatest,
      list_usage_queries: () => data.queries,
      list_usage_cache: () => data.caches,
      list_usage_samples: () => [],
      ensure_profile_usage: (args) => data.queries.find((query) => query.config.identity.profileId === args.profileId) ?? null,
      // The update never finishes, so its progress and cancel stay on screen.
      maintain_registered_cli: (args) => {
        window.__TAURI_INTERNALS__.runCallback(window.__feedbackProgress, { payload: { toolId: args.toolId, output: data.output } });
        return new Promise(() => {});
      },
    },
    records: {
      list_projects: () => [],
      list_history_sessions: (args) => {
        const filter = args.filter ?? {};
        return data.sessions.filter((item) => (!filter.search || data.hits.includes(item.id)) && (!filter.toolId || item.toolId === filter.toolId) && (!filter.favoriteOnly || item.favorite));
      },
      history_search_previews: ({ ids, query }) => {
        const entry = data.messages.find(message => message.kind === 'conversation' && message.text.includes(query));
        if (!entry) return [];
        const at = entry.text.indexOf(query);
        return ids.filter(id => data.hits.includes(id)).map(sessionId => ({
          sessionId, messageId: entry.id, before: entry.text.slice(Math.max(0, at - 10), at), hit: query, after: entry.text.slice(at + query.length, at + query.length + 48),
        }));
      },
      get_history_session: async (args) => {
        const detail = await base('get_history_session', { id: 's1' });
        return { ...detail, session: data.sessions.find((item) => item.id === args.id), messages: data.messages, resumeReason: null };
      },
      copy_history_resume_command: () => { if (data.resumeError) throw data.resumeError; return data.resumeCommand; },
      ...(data.launch ? { get_launch_settings: () => data.launch } : {}),
    },
    chat: {
      list_projects: () => [{ id: 'core', name: 'core', path: '/Users/demouser/project/core', available: true, preferredTool: 'codex', lastOpened: 1, modelOverrides: {}, selectedProfiles: {}, appliedProfiles: {}, reapplyProfiles: {} }],
      acp_worktree_changes: (args) => data.worktree ?? base('acp_worktree_changes', args),
    },
    workbench: {
      list_projects: () => data.projects,
      ...(data.recent ? {
        list_history_sessions: () => data.recent,
        get_registered_tool_workspace: (args) => workspaceOf(args.toolId),
        list_cli_adapters: async (args) => {
          const listed = await base('list_cli_adapters', args);
          return { ...listed, managedIds: data.toolIds, registered: listed.registered.filter((tool) => data.toolIds.includes(tool.id)) };
        },
      } : {}),
      list_workbench_sessions: () => data.terminals.map((item) => ({ ...item.session })),
      // The replay carries each session's title, so an idle terminal never reads as fresh output.
      replay_workbench_session: (args) => btoa(String.fromCharCode(...new TextEncoder().encode(`\u001b]0;${data.terminals.find((item) => item.session.id === args.sessionId)?.title ?? ''}\u001b\\${data.transcript}`))),
      resolve_git_roots: () => data.gitRoots,
      resize_workbench_session: () => null,
    },
  }[kind];
  Object.assign(answers, { get_bootstrap: bootstrap, set_language: bootstrap });
  if (kind === 'chat' || kind === 'workbench') {
    answers.workbench_git_context = () => null;
    const permission = (id) => ({ kind: 'tool', id: `tool:${id}`, callId: id, title: 'npm run verify', toolKind: 'execute', status: 'pending', content: [], locations: [], rawInput: null, turnId: 'turn-1', subagent: null, permission: { requestId: `${id}-request`, turnId: 'turn-1', options: [{ optionId: 'allow', name: '允许一次', kind: 'allow_once' }, { optionId: 'reject', name: '拒绝', kind: 'reject_once' }] } });
    const snapshots = async () => {
      const [snapshot] = await base('list_acp_sessions', {});
      if (kind === 'chat') return [{ ...snapshot, projectId: 'core', directory: '/Users/demouser/project/core', timeline: data.timeline, terminals: data.terminals, plan: [], info: { ...snapshot.info, title: '整理宣传手册' }, ...(data.state ? { state: data.state, lastTurnReason: '' } : {}) }];
      return data.chats.map((chat) => ({
        ...snapshot, id: chat.id, toolId: chat.toolId, projectId: chat.projectId, directory: chat.directory, state: chat.state, nativeSessionId: `native-${chat.id}`,
        info: { ...snapshot.info, title: chat.title }, terminals: [], plan: [],
        pending: chat.pending ?? (chat.state === 'waiting_permission' ? [`${chat.id}-request`] : []),
        lastTurnReason: chat.state === 'ready' ? 'end_turn' : '', endReason: chat.state === 'failed' ? 'exited' : '',
        timeline: chat.timeline ?? [{ ...snapshot.timeline[0], text: chat.title }, ...(chat.state === 'waiting_permission' ? [permission(chat.id)] : [])],
      }));
    };
    answers.list_acp_sessions = snapshots;
    answers.acp_session = async (args) => (await snapshots()).find((item) => item.id === args.sessionId) ?? null;
  }
  window.__TAURI_INTERNALS__.invoke = async (command, args = {}) => {
    if (command === 'plugin:event|listen' && args.event === 'cliora:maintenance-progress') window.__feedbackProgress = args.handler;
    return Object.hasOwn(answers, command) ? structuredClone(await answers[command](args)) : base(command, args);
  };
  if (kind === 'workbench') {
    // A working CLI keeps repainting its title and status line.
    let tick = 0;
    setInterval(() => {
      tick += 1;
      for (const { session, title, working } of data.terminals) {
        if (working) window.__output?.(session.id, `\u001b]0;${'⠋⠙⠹⠸⠼⠴'[tick % 6]} ${title}\u001b\\\u001b[s\u001b[4A\r• \u001b[2mChecking generated footer layout (1m ${10 + tick % 50}s • esc to interrupt)\u001b[0m\u001b[K\u001b[u`);
      }
    }, 400);
  }
}
