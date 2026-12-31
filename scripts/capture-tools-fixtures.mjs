/** Synthetic data of the tools page at a real scale. Installed after `mock` (capture-ui-mock.mjs), whose other answers stay. */
export const TOOLS_NOW = Date.parse('2026-12-25T20:10:00+08:00');

const FEW = [['claude_code', 'Claude Code', '2.1.357'], ['codex', 'Codex', '0.180.0'], ['pi', 'Pi', '0.99.1'], ['open_code', 'OpenCode', '1.4.2']];
const MANY = [...FEW, ['grok', 'Grok', '1.0.46'], ['omp', 'oh-my-pi', '19.4.10'], ['kimi_code', 'Kimi Code', '1.31.0'], ['qoder_cn', 'Qoder CN', '0.9.12'], ['codebuddy', 'CodeBuddy', '2.4.0'], ['mimo_code', 'MiMo Code', '0.8.3'],
  ['cline', 'Cline', '3.2.1'], ['devin', 'Devin', '1.7.0'], ['command_code', 'Command Code', '0.5.2'], ['antigravity', 'Antigravity', '1.5.9'], ['kiro', 'Kiro', '1.2.0'], ['deepseek', 'DeepSeek Harness', null]];

/** `configs`: 'few' (three with quotas), 'many' (fourteen), 'none', 'plain' (three without a quota). */
export function toolsData({ tools = 'few', configs = 'few', file = 'match', items = 'many', failed = false } = {}) {
  const at = (hours) => new Date(TOOLS_NOW + hours * 3_600_000).toISOString();
  const profile = (id, name, model, host, authentication = { kind: 'api_key' }) => ({ id, tool: 'claude_code', name, version: 1, revision: `r-${id}`, inheritCommon: false, files: {}, suppressed: {}, nativeCredentials: {}, authentication,
    connection: { providerId: 'custom', interfaceFormat: 'anthropic_messages', baseUrl: host ? `https://${host}/v1` : null, model, secretRef: null, authEnvVar: null } });
  const few = [profile('official', '官方账号', 'claude-opus-5-5', '', { kind: 'none' }), profile('team', '团队网关', 'claude-sonnet-5', 'gateway.example.com'), profile('spare', '备用密钥', 'claude-haiku-5', 'api.example.com')];
  const more = ['夜间批处理', '代码审查专用', '面向跨境电商项目的长期稳定备用网关配置（华东二区）', 'GLM Coding Plan', 'Kimi 长上下文', 'Quarterly planning workspace gateway, west region', '本地推理', 'DeepSeek 直连', '演示环境', '只读巡检', '客户现场'].map((name, index) => profile(`more-${index}`, name, ['claude-sonnet-5', 'glm-5.4', 'kimi-k3', 'claude-opus-5-5-20261101-thinking'][index % 4], ['relay.example.com', 'open.example.cn', 'llm.internal.example.net'][index % 3]));
  const profiles = configs === 'none' ? [] : configs === 'many' ? [...few, ...more] : few;
  const metric = (id, label, used, hours, extra = {}) => ({ id, label, subject: 'plan', subjectId: null, unit: { kind: 'requests' }, used: null, remaining: null, total: null, sourcePercent: used, unlimited: false, expiresAt: null, neverExpires: false, window: { durationSeconds: 18_000, resetsAt: hours ? at(hours) : null, recovery: 'fixed' }, missingReason: null, ...extra });
  const readings = { official: [0.03, [metric('hour', '5 小时', 28, 2.2), metric('week', '本周', 59, 76)]], team: [0.05, [metric('day', '今日', 12, 3.8)]], spare: [30, [metric('left', '余额', 65, 0, { unit: { kind: 'currency', code: 'USD' }, used: 32.5, remaining: 17.5, total: 50, sourcePercent: null })]],
    'more-3': [0.1, [metric('hour', '5 小时', 94, 1.1), metric('week', '本周', 100, 30)]], 'more-7': [9, [metric('month', '本月套餐额度', 41, 200)]] };
  const queries = configs === 'plain' ? [] : profiles.filter(({ id }) => readings[id]).map(({ id }) => ({ id: `quota-${id}`, version: 1, generation: 1, credentials: [], config: { schemaVersion: 1, label: '官方套餐', site: 'https://quota.example.com', identity: { profileId: id, accountId: null, contextId: null, subject: 'plan', subjectId: null }, program: { kind: 'builtin', provider: 'glm', templateVersion: 1 }, parameters: {}, targets: [], enabled: true, refreshIntervalSeconds: 0 } }));
  const caches = queries.map((query) => { const [hours, metrics] = readings[query.config.identity.profileId]; const measuredAt = at(-hours); return { queryId: query.id, generation: 1, success: { execution: { kind: 'saved', queryId: query.id, generation: 1, identity: query.config.identity }, source: 'builtin:glm:1', attemptedAt: measuredAt, measuredAt, result: { schemaVersion: 1, status: 'success', metrics, errors: [] } }, attemptedAt: measuredAt, errors: [], nextAllowedAt: 0, nextAutoAt: 0, failures: 0, authPaused: false, refreshing: false }; });
  const servers = ['filesystem', 'github', 'chrome-devtools', 'postgres-readonly', 'linear', 'sentry', 'figma', 'playwright', 'grafana', 'kubernetes', 'slack', 'notion', 'redis', 'elasticsearch', 'context7', 'browser-tools', 'jira', 'confluence', 's3-browser', 'openapi', 'terraform', 'vault-metadata', 'datadog', 'a-very-long-model-context-protocol-server-name-for-the-order-export-service'];
  const mcp = (items === 'none' ? [] : servers).map((name, index) => ({ name, transport: index % 3 === 1 ? 'http' : 'stdio', command: index % 3 === 1 ? '' : 'npx', args: index % 3 === 1 ? [] : ['-y', `@example/server-${name}`], cwd: null, url: index % 3 === 1 ? `https://mcp.example.com/${name}` : null, env: {}, headers: {}, inLibrary: index < 3, enabled: index % 5 !== 3, protectedValues: index === 1, readOnly: index === 7, source: index === 7 ? '项目 .mcp.json' : undefined }));
  const verbs = ['审查代码变更', '提取 PDF 文本并填写表单', '生成发布说明', '排查线上故障', '编写端到端测试', '整理会议纪要', '梳理数据库迁移步骤', '检查无障碍问题'];
  const names = ['code-review', 'pdf-processing', 'release-notes', 'incident-response', 'e2e-writer', 'meeting-notes', 'schema-migration', 'accessibility-audit'];
  const skills = items === 'none' ? [] : Array.from({ length: 120 }, (_, index) => ({ name: index < 8 ? names[index] : `${names[index % 8]}-${String(Math.floor(index / 8)).padStart(2, '0')}`, path: `/Users/demouser/.claude/skills/${index}`, detail: index % 11 === 5 ? '' : `${verbs[index % 8]}。在处理相关文件或用户明确要求时使用，结果写回当前仓库。`, state: index % 9 === 0 ? 'managed' : index % 17 === 4 ? 'read_only' : 'external', packageId: null, origin: index % 13 === 6 ? 'plugin' : undefined, pluginName: index % 13 === 6 ? 'code-review@official' : undefined, pluginEnabled: true, issues: index === 9 ? ['description_long'] : [] }));
  const agents = (items === 'none' ? [] : ['reviewer', 'test-writer', 'release-captain', 'docs-editor', 'migration-planner', 'security-auditor', 'performance-profiler', 'api-designer', 'plugin-reviewer', 'triage']).map((name, index) => ({ id: name, name, description: ['审查正确性、安全与边界条件', '为改动补上最小而有效的回归测试', '核对版本号、变更清单与发布步骤', '把说明改得更短、更准确'][index % 4], path: `/Users/demouser/.claude/agents/${name}.md`, format: 'markdown', content: `---\nname: ${name}\ndescription: 审查正确性、安全与边界条件\ntools: Read, Grep, Glob\nmodel: inherit\n---\n检查改动影响，引用具体证据并说明验证范围。\n`, enabled: index !== 4, readOnly: index === 8, owner: index === 8 ? '插件：code-review@official' : '独立定义', detail: '下一次委派读取此定义' }));
  const plugins = (items === 'none' ? [] : ['Code Review', 'Release Kit', 'Organization Baseline', 'Browser Tools', 'Docs Sync', 'Cloud Inspector']).map((name, index) => ({ id: `${name.toLowerCase().replaceAll(' ', '-')}@official`, name, source: `${name.toLowerCase().replaceAll(' ', '-')}@official`, version: `1.${index}.0`, scope: 'user', enabled: index !== 3, state: 'installed_load_unknown', policy: index === 2 ? 'REQUIRED' : 'AVAILABLE', readOnly: index === 2, root: `/Users/demouser/.claude/plugins/${index}`, resources: ['agents', 'skills', 'commands', 'mcp', 'hooks'].slice(0, 1 + index % 5).map((kind) => ({ kind, path: `/Users/demouser/.claude/plugins/${index}/${kind}`, ownerId: name })) }));
  const accounts = (items === 'none' ? [] : [['工作账号', 'dev@example.com', 'signed_in', 'Max'], ['个人账号', 'personal@example.com', 'signed_in', 'Pro'], ['客户现场专用账号（只在外部网络使用）', null, 'signed_out', null]]).map(([label, email, state, plan], index) => ({ id: `account-${index}`, toolId: 'claude_code', provider: 'anthropic', version: 1, label, state, identity: email ? { subject: email, email, plan, source: 'synthetic' } : null, context: { id: `context-${index}` }, retiredContexts: [], pendingLogin: null, detail: null, checkedAt: 1 }));
  return { now: TOOLS_NOW, tools: tools === 'many' ? MANY : FEW, updates: ['codex', 'kimi_code'], broken: tools === 'many' ? ['cline'] : [], profiles, used: configs === 'none' ? null : 'official', file, queries, caches, mcp, skills, agents, plugins, accounts, items, failed };
}

/** Serialized into the page. */
export function installToolsFixtures({ data, storage = {} }) {
  for (const [key, value] of Object.entries(storage)) localStorage.setItem(key, value);
  const internals = window.__TAURI_INTERNALS__;
  const base = internals.invoke;
  const applied = { id: data.used };
  const native = { provider: 'anthropic', authKind: 'oauth', state: 'signed_in', identity: { subject: 'dev', email: 'dev@example.com', plan: 'Max', source: 'synthetic' }, detail: '原生本地账号状态；未在线核验。', managedAccountId: null };
  const answer = async (command, args) => {
    if (command === 'get_bootstrap' || command === 'set_language') { const value = await base('get_bootstrap', {}); return { ...value, preferences: { ...value.preferences, language: args.language ?? localStorage.getItem('cliora:language') ?? 'zh', managed_tools: data.tools.map(([id]) => id) }, tools: data.tools.map(([id, name]) => ({ id, name })) }; }
    if (command === 'list_cli_adapters') { const value = await base(command, args); const model = value.registered.find((item) => item.id === 'claude_code'); return { ...value, registered: data.tools.map(([id, name]) => ({ ...model, id, name })), managedIds: data.tools.map(([id]) => id) }; }
    if (command === 'cli_latest_version') return data.updates.includes(args.toolId) ? '9.0.0' : data.tools.find(([id]) => id === args.toolId)?.[2] ?? '1.0.0';
    if (command === 'get_registered_tool_context') return { effectiveContextId: 'ctx', nativeContextError: null };
    if (command === 'get_registered_tool_workspace') {
      if (data.failed && !args.summary) throw { message: '无法读取 ~/.claude/settings.json：权限不足' };
      const value = await base(command, { ...args, toolId: 'claude_code' });
      const [id, , version] = data.tools.find(([tool]) => tool === args.toolId);
      const mine = id === 'claude_code';
      const used = data.profiles.find((item) => item.id === applied.id);
      const path = `/Users/demouser/.local/bin/${id}`;
      return { ...value, profileModelSummaries: undefined, profiles: mine ? data.profiles : data.profiles.slice(0, 1).map((item) => ({ ...item, tool: id })), common: null, appliedFileState: args.summary ? 'unchecked' : data.file, effectiveContextId: 'ctx',
        binding: mine && used ? { scopeKey: 'global', tool: id, profileId: used.id, profileVersion: 1, appliedProfileAvailable: true, appliedSummary: { profileVersion: 1, profileRevision: used.revision, authentication: used.authentication, contextId: null, providerId: 'custom', baseUrl: null, model: used.connection.model }, commonVersion: null, commonRevision: null } : null,
        probe: { ...value.probe, tool: id, latestVersionSupported: true, selectedPath: version && !data.broken.includes(id) ? path : null, installations: version ? [{ path, version, status: data.broken.includes(id) ? 'probe_failed' : 'available', source: 'native', detail: data.broken.includes(id) ? '启动后立即退出' : null }] : [], upgradeCommand: `${id} update`, nativeFiles: args.summary ? [] : [{ role: 'settings', path: '/Users/demouser/.claude/settings.json', format: 'json', writable: true, sensitive: false }] } };
    }
    if (command === 'apply_registered_native_profile') { applied.id = args.profileId; return { transactionId: 'apply', changedFiles: [], status: 'written_for_next_session' }; }
    if (command === 'list_usage_queries') return data.queries;
    if (command === 'list_usage_cache') return data.caches;
    if (command === 'list_usage_samples') return [];
    if (command === 'ensure_profile_usage') return null;
    if (command === 'list_native_mcp') return { entries: data.mcp, issues: [] };
    if (command === 'list_mcp_definitions') return data.mcp.filter((item) => item.inLibrary).map((item) => ({ ...item, id: `mcp-${item.name}`, version: 1 }));
    if (command === 'scan_native_skills') return data.skills;
    if (command === 'read_native_skill') { const item = data.skills.find((skill) => skill.path === args.directory); return { name: item.name, path: item.path, content: `---\nname: ${item.name}\ndescription: ${item.detail}\nallowed-tools: Read, Bash\n---\n# ${item.name}\n\n先读取用户给出的文件，再按下面的步骤处理。\n\n## 步骤\n\n1. 确认输入文件与目标格式。\n2. 运行 \`scripts/run.py\`，检查输出。\n3. 说明改动与没有处理的部分。\n\n## 限制\n\n- 不上传任何文件。\n- 不修改原始输入。\n` }; }
    if (command === 'list_native_skill_files') return { files: [{ path: 'SKILL.md', size: 420 }, { path: 'scripts/run.py', size: 1804 }], truncated: false };
    if (command === 'resolve_native_skill_references') return args.targets.map(() => null);
    if (command === 'scan_native_agents') return { target: args.target, capability: { version: '2.1.357', supported: true, format: 'markdown', template: '', detail: '下一次委派读取定义' }, entries: data.agents, baseline: 'agents', detail: '合成原生定义' };
    if (command === 'preview_native_plugins' || command === 'scan_native_plugins') { const value = await base(command, args); return { ...value, entries: data.plugins }; }
    if (command === 'list_accounts') return data.accounts;
    if (command === 'discover_native_logins') return { toolId: args.toolId, checkedAt: Math.floor(data.now / 1000), nativeQuotaAvailable: true, ...(args.includeQuota ? { nativeQuota: [{ label: '5 小时', remaining: 0.72, resetAt: data.now + 7_900_000 }, { label: '本周', remaining: 0.41, resetAt: data.now + 270_000_000 }] } : {}), logins: data.items === 'none' ? [] : [native] };
    return base(command, args);
  };
  internals.invoke = (command, args = {}) => answer(command, args);
}
