/** Synthetic home page data at a real scale: one business project of 103 repositories in 9 name groups. */
const GROUPS = [
  ['aurora-web', ['checkout', 'catalog', 'account', 'search', 'cart', 'landing', 'support', 'reviews', 'wishlist', 'promotions', 'storybook', 'design-elements', 'loyalty', 'giftcards']],
  ['aurora-api', ['orders', 'payments', 'inventory', 'shipping', 'refunds', 'customers', 'pricing', 'coupons', 'tax', 'invoices', 'notifications', 'webhooks', 'sessions', 'subscriptions', 'addresses']],
  ['harbor', ['gateway', 'router', 'limits', 'certificates', 'audit', 'metrics', 'console', 'scheduler', 'registry', 'mirror', 'policies', 'tokens']],
  ['atlas', ['ingest', 'warehouse', 'quality', 'lineage', 'exports', 'dashboards', 'features', 'reports', 'streaming', 'backfill', 'catalog', 'settlement-reconciliation-pipeline']],
  ['mobile', ['ios', 'android', 'shared', 'push', 'widgets', 'watch', 'e2e', 'assets', 'release', 'analytics', 'onboarding']],
  ['infra', ['live', 'modules', 'network', 'clusters', 'secrets-sync', 'runners', 'images', 'dns', 'backups', 'alerts', 'budget']],
  ['docs', ['site', 'handbook', 'api-reference', 'runbooks', 'changelog', 'tutorials', 'brand', 'search', 'templates', 'glossary']],
  ['jobs', ['worker', 'mailer', 'thumbnails', 'cleanup', 'digest', 'importer', 'retention', 'replay', 'geo', 'translate']],
  ['tools', ['codemod', 'lint-rules', 'release-bot', 'fixtures', 'load-test', 'profiler', 'schema-diff', 'playground']],
];
const HOME = '/Users/demouser/work';
const HOST = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
export const HOME_NOW = Date.parse('2026-12-25T20:10:00+08:00');

export function homeData({ business = true, directories = 4 } = {}) {
  const branches = ['main', 'main', 'develop', 'main', 'release/4.2', 'main', 'feature/AUR-2041-streaming-export', 'develop'];
  const minutes = [3, 41, 95, 180, 400, 1300, 2900, 4300, 5900, 9000, 14_000, 21_000];
  const projects = [];
  const used = (index) => index % 3 === 0 && index / 3 < minutes.length ? minutes[index / 3] : null;
  const names = GROUPS.flatMap(([group, items]) => items.map((item) => `${group}-${item}`));
  const repositories = names.map((name, index) => {
    const path = `${HOME}/aurora/${name}`;
    const gone = index === 57;
    const at = used(index);
    if (at != null) projects.push({ id: `backed-${index}`, name, path, available: true, workspaceBacked: true, preferredTool: 'claude_code', lastOpened: Math.floor(HOME_NOW / 1000) - at * 60, modelOverrides: {}, selectedProfiles: {}, appliedProfiles: {}, reapplyProfiles: {} });
    const worktrees = [{ name, branch: branches[index % branches.length], path, current: true }];
    if (index === 4 || index === 15) worktrees.push({ name: `${name}-review`, branch: 'feature/review', path: `${path}-review`, current: false });
    return { id: `repo-${index}`, name, favorite: index === 14 || index === 3, locations: [{ id: `location-${index}`, hostId: HOST, path, projectId: at != null ? `backed-${index}` : null, targetId: null, available: !gone, kind: 'repository', reason: gone ? '目录不存在' : null, worktrees: gone ? [] : worktrees }] };
  });
  const own = [['notes-vault', 26, 'claude_code'], ['dotfiles', 1500, 'codex'], ['family-photos-importer-with-a-rather-long-name', 9000, 'pi'], ['old-prototype', 30_000, null]];
  for (let index = 0; index < directories; index += 1) {
    const [name, at, preferredTool] = own[index] ?? [`sandbox-${String(index).padStart(2, '0')}`, 40_000 + index * 60, ['claude_code', 'codex', 'pi'][index % 3]];
    projects.push({ id: `dir-${index}`, name, path: `/Users/demouser/projects/${name}`, available: index !== 3, preferredTool, lastOpened: Math.floor(HOME_NOW / 1000) - at * 60, modelOverrides: {}, selectedProfiles: {}, appliedProfiles: {}, reapplyProfiles: {} });
  }
  const recent = [
    ['claude_code', '给订单导出补上取消与失败重试，并核对大文件时的内存占用', 'aurora-api-orders', 9], ['codex', '重做结算页布局', 'aurora-web-checkout', 38], ['pi', '清理历史分区', 'atlas-warehouse', 130], ['claude_code', '统一按钮圆角', 'aurora-web-design-elements', 1500], ['codex', '整理发布脚本', 'tools-release-bot', 2900], ['codex', '补齐退款接口测试', 'aurora-api-refunds', 4000],
  ].map(([toolId, title, folder, at], index) => ({ id: `record-${index}`, nativeId: `native-${index}`, toolId, title, cwd: `${HOME}/aurora/${folder}`, model: null, projectId: null, startedAt: HOME_NOW - (at + 20) * 60_000, updatedAt: HOME_NOW - at * 60_000, favorite: false, partial: false, stale: false, messageCount: 12, usageCount: 0 }));
  return {
    now: HOME_NOW, projects, recent,
    workspaces: business ? [
      { id: 'aurora', name: 'Aurora 平台', revision: 3, manifestPath: `${HOME}/aurora.dev-workspace.json`, manifestRevision: 3, error: null, repositories },
      { id: 'lab', name: '实验室', revision: 1, manifestPath: null, manifestRevision: null, error: null, repositories: [{ id: 'lab-0', name: 'lab-sketches', favorite: false, locations: [{ id: 'lab-l', hostId: HOST, path: `${HOME}/lab/sketches`, projectId: null, targetId: null, available: true, kind: 'repository', reason: null, worktrees: [{ name: 'sketches', branch: 'main', path: `${HOME}/lab/sketches`, current: true }] }] }] },
    ] : [],
  };
}

/** Serialized into the page: a whole synthetic backend for the home page and the launcher it hands over to. */
export function installHomeFixtures({ data, theme = 'light', yolo = false, fail = [], remote = false, tools = ['claude_code', 'codex', 'pi', 'opencode', 'grok'], storage = {} }) {
  for (const [key, value] of Object.entries(storage)) if (localStorage.getItem(key) === null) localStorage.setItem(key, value);
  const known = { claude_code: ['Claude Code', '2.1.357'], codex: ['Codex', '0.180.0'], pi: ['Pi', '0.99.1'], opencode: ['OpenCode', '1.4.2'], grok: ['Grok', null] };
  const callbacks = [];
  const calls = [];
  const host = { id: 'host-1', name: '构建机-07', host: '10.20.0.7', port: 22, user: 'dev', authMethod: 'key', identityFile: null, sshConfig: null, defaultPath: '/srv', enabled: true, createdAt: 1, updatedAt: 1 };
  if (remote) localStorage.setItem('cliora:remote-target', host.id);
  const profile = (tool, id, name, model) => ({ id, tool, name, version: 1, revision: id, files: {}, suppressed: {}, nativeCredentials: {}, connection: { model } });
  const profiles = { claude_code: [profile('claude_code', 'official', '官方账号', 'claude-opus-5-5'), profile('claude_code', 'team', '团队网关', 'claude-sonnet-5')], codex: [profile('codex', 'daily', '日常开发', 'gpt-6.3')] };
  const supported = { state: 'supported', reason: '' };
  const answers = {
    get_bootstrap: () => ({ preferences: { schema_version: 1, managed_tools: tools, theme, remote_ssh_enabled: remote, language: localStorage.getItem('cliora:language') ?? undefined }, tools: tools.map((id) => ({ id, name: known[id][0] })) }),
    set_language: () => answers.get_bootstrap(),
    list_cli_adapters: () => ({ registered: tools.map((id) => ({ id, name: known[id][0], interfaceFormats: [], yoloAvailable: id !== 'pi', resumeLatestAvailable: true, launchForm: 'terminal', launch: supported, nativeConfig: supported, resume: { state: 'available', reason: '' }, history: { state: 'available', reason: '' }, resources: supported, projectModelOverride: false })), managedIds: tools, preservedUnknown: [] }),
    get_launch_settings: () => ({ selected: 'workbench', terminals: [{ id: 'workbench', label: '工作台', available: true }], worktreeLaunch: 'direct', cliMode: yolo ? 'yolo' : 'normal', projectMode: yolo ? 'yolo' : 'normal' }),
    get_registered_tool_workspace: ({ toolId, summary }) => {
      const path = known[toolId][1] ? `/opt/homebrew/bin/${toolId}` : null;
      const own = profiles[toolId] ?? [];
      return { probe: { tool: toolId, latestVersionSupported: true, selectedPath: path, installations: path ? [{ path, version: known[toolId][1], status: 'available', source: 'npm', detail: null }] : [], nativeFiles: [], nativeWrites: supported, interfaceFormats: [], providerPresets: [], dependencies: [], installUrl: '', upgradeHint: '' }, profiles: own, binding: own.length ? { scopeKey: 'global', tool: toolId, profileId: own[0].id, profileVersion: 1, managed: {}, appliedProfileAvailable: true, appliedSummary: { authentication: { kind: 'native' }, providerId: null, baseUrl: null, model: own[0].connection.model, contextId: null, profileVersion: 1, profileRevision: own[0].revision } } : null, appliedFileState: summary || !own.length ? 'unchecked' : 'unchanged', snapshots: [], recoveryNeeded: [], common: null, customPath: null, profileModelSummaries: {} };
    },
    list_projects: () => data.projects,
    list_business_workspaces: () => data.workspaces,
    refresh_workspace_manifest: ({ workspaceId }) => data.workspaces.find((item) => item.id === workspaceId) ?? null,
    list_history_sessions: () => data.recent,
    list_workbench_sessions: () => data.live ?? [],
    resolve_git_roots: ({ directories }) => Object.fromEntries(directories.filter((path) => !path.includes('photos')).map((path) => [path, { mainCheckout: path, repository: path.split('/').pop(), branch: 'main', commit: 'a1b2c3d', worktree: null, isWorktree: false }])),
    worktree_base_preview: ({ base }) => ({ kind: base?.kind ?? 'default', reference: base?.reference ?? 'origin/main', commit: 'a1b2c3d4', shortCommit: 'a1b2c3d', remote: 'origin', branch: 'main', proposedBranch: 'task/demo', degraded: null, available: true, reason: null, candidates: ['origin/main', 'origin/develop', 'origin/release/4.2'], branches: ['main', 'develop'] }),
    list_remote_targets: () => remote ? [host] : [],
    list_remote_projects: () => remote ? data.projects.filter((item) => item.workspaceBacked).map((item, index) => ({ id: `r${index}`, targetId: host.id, name: item.name, path: `/srv/teams/aurora/${item.name}`, preferredTool: item.preferredTool, updatedAt: 1 })) : [],
    probe_remote_clis: ({ toolIds }) => toolIds.map((toolId) => ({ targetId: host.id, toolId, executable: toolId, installed: !!known[toolId][1], version: known[toolId][1], detail: null })),
    launch_workspace_cli: args => answers.launch_cli(args),
    launch_cli: ({ request }) => ({ status: 'started', mode: request.mode, sessionId: null, ...(window.__homeLaunchResult ?? {}) }),
    get_tray_status: () => ({ available: false, error: null }),
    workbench_replay: () => ({ dataBase64: '', endOffset: 0, cols: 80, rows: 24 }),
  };
  Object.assign(window, {
    isTauri: true, __homeCalls: calls, __homeFail: new Set(fail),
    __TAURI_EVENT_PLUGIN_INTERNALS__: { unregisterListener: () => {} },
    __TAURI_INTERNALS__: {
      transformCallback: (callback) => callbacks.push(callback) - 1,
      runCallback: (id, value) => callbacks[id]?.(value),
      invoke: async (command, args = {}) => {
        calls.push({ command, args: structuredClone(args) });
        if (window.__homeFail.has(command)) throw { message: '无法打开本机数据库' };
        if (answers[command]) return structuredClone(answers[command](args));
        if (command.startsWith('plugin:event|')) return 1;
        return command.startsWith('list_') ? [] : null;
      },
    },
  });
}
