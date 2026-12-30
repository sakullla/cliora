/** Fictional data for capture-paper-pages.mjs: names, paths and hosts are invented. */
import { installMock as installMemoryMock, fixtures as memoryFixtures } from './capture-memory.mjs';

const DAY = 86400;
const NOW = Math.floor(Date.now() / 1000);

function libraryData(options = {}) {
  const topics = ['代码审查', '整理发布说明', '补齐边界测试', '排查内存增长', '生成接口文档', '重构表单校验', '检查 SQL 索引', '回归验证清单', '迁移到新调度器', '统一按钮圆角', 'Write a migration plan for the billing service and list every rollback step', '为导出任务补充进度、取消与失败重试，并核对大文件下的峰值内存'];
  const tags = ['审查', '发布', '测试', '性能', '文档', '前端', '数据库'];
  const body = (title, index) => `${title}\n\n先阅读改动涉及的文件，说明影响用户的行为，再给出具体文件和可执行的建议。\n\n1. 列出改动的入口和直接调用方。\n2. 核对边界条件：空数据、超时、重复提交、权限不足。\n3. 对每个问题给出最小复现步骤。\n\n完成后运行 npm test，并附上失败用例的输出。${index % 4 === 0 ? '\n\n登录示例服务时使用 {{cliora-secret:00000000-0000-4000-8000-000000000001}}，不要把值写进日志。' : ''}`;
  const item = (kind, index, title) => ({ id: `${kind}-${index}`, kind, title, body: body(title, index), category: [tags[index % 7], index % 3 === 0 ? tags[(index + 2) % 7] : ''].filter(Boolean).join(','), projectId: index % 5 === 2 ? 'cliora' : null, version: 1, updatedAt: NOW - index * DAY / 3 });
  return {
    ...options,
    prompts: options.empty ? [] : Array.from({ length: 124 }, (_, index) => item('prompt', index, index < 12 ? topics[index] : `${topics[index % 10]} · ${['订单', '结算', '搜索', '登录', '报表', '通知'][index % 6]}${Math.floor(index / 12)}`)),
    rules: options.empty ? [] : Array.from({ length: 36 }, (_, index) => item('rule', index, ['提交前先跑测试', '用中文写提交说明', '不改生成文件', '数据库迁移只增不改', '接口变更同步更新两端类型与文档，并在说明里写明兼容性影响'][index % 5] + (index > 4 ? ` · ${index}` : ''))),
    mcp: options.empty ? [] : Array.from({ length: 48 }, (_, index) => ({ id: `mcp-${index}`, name: ['filesystem', 'github', 'chrome-devtools', 'postgres-readonly', 'figma-context', 'observability-dashboards-and-alerts-for-production'][index % 6] + (index > 5 ? `-${index}` : ''), transport: index % 6 === 1 ? 'http' : 'stdio', command: index % 6 === 1 ? '' : 'npx', args: index % 6 === 1 ? [] : ['-y', `@example/server-${index}`, '/work/projects'], cwd: index % 6 === 3 ? '/work/projects/data-pipeline' : null, url: index % 6 === 1 ? 'https://mcp.example.com/github/' : null, env: index % 6 === 3 ? { DATABASE_URL: 'x', PGSSLMODE: 'x' } : {}, headers: index % 6 === 1 ? { Authorization: 'x' } : {}, inLibrary: true, version: 1 })),
    skills: options.empty ? [] : Array.from({ length: 60 }, (_, index) => ({ id: `skill-${index}`, name: ['code-review', 'pdf-processing', 'release-notes', 'requirement-clarification', 'frontend-visual-regression-and-accessibility-audit'][index % 5] + (index > 4 ? `-${index}` : ''), description: ['检查变更中的正确性、边界条件与可维护性', '提取 PDF 文本、填写表单并合并文件', '根据提交整理面向用户的发布说明', '写代码前先问清目标与范围', '比对页面截图并检查键盘与读屏可达'][index % 5], fileCount: 2 + index % 7, digest: 'd', source: index % 3 ? '/work/skills' : 'local_directory', compatibility: null, inLibrary: true, issues: index === 7 ? ['description_missing'] : [], updatedAt: NOW - index * DAY, version: 1 })),
    secrets: options.empty ? [] : Array.from({ length: 14 }, (_, index) => ({ id: `00000000-0000-4000-8000-0000000000${String(index + 1).padStart(2, '0')}`, alias: ['示例服务账号', 'STAGING_DATABASE_URL', '发布签名口令', 'npm 发布令牌', '用于生产环境只读查询的观测平台访问令牌'][index % 5] + (index > 4 ? ` ${index}` : ''), reference: `{{cliora-secret:00000000-0000-4000-8000-0000000000${String(index + 1).padStart(2, '0')}}}`, status: index === 3 ? 'missing' : 'available', version: 1, createdAt: NOW, updatedAt: NOW })),
  };
}

function libraryOverrides(data) {
  const internals = window.__TAURI_INTERNALS__;
  const invoke = internals.invoke;
  const failed = () => { throw { message: '数据库暂时被其他进程占用', action: '稍后重试；已有内容不会改变。' }; };
  internals.invoke = async (command, args = {}) => {
    if (data.fail && ['list_library_items', 'list_mcp_definitions', 'list_skill_packages'].includes(command)) return failed();
    if (command === 'list_library_items') return (args.kind === 'rule' ? data.rules : data.prompts).filter((item) => !args.search || (item.title + item.body).includes(args.search));
    if (command === 'list_mcp_definitions') return data.mcp;
    if (command === 'list_mcp_placements') return data.mcp.flatMap((item, index) => index % 2 ? [] : [{ definitionId: item.id, toolId: 'codex', scope: 'global', projectPath: null, enabled: true }, { definitionId: item.id, toolId: 'claude_code', scope: 'global', projectPath: null, enabled: true }]);
    if (command === 'list_skill_packages') return data.skills;
    if (command === 'list_skill_installations') return data.skills.filter((_, index) => index % 2 === 0).map((item) => ({ packageId: item.id, toolId: 'codex', scope: 'global', projectPath: null, targetPath: `/work/.codex/skills/${item.name}`, state: 'current' }));
    if (command === 'list_rule_placements') return data.rules.flatMap((item, index) => index % 3 ? [] : [{ ruleId: item.id, toolId: 'codex', scope: 'global', projectPath: null, state: 'current' }, { ruleId: item.id, toolId: 'claude_code', scope: 'global', projectPath: null, state: index ? 'current' : 'drifted' }]);
    if (command === 'list_prompt_secret_page') { const items = data.secrets.filter((item) => item.alias.includes(args.search ?? '')); return { items: items.slice(args.offset ?? 0, (args.offset ?? 0) + 50), total: data.secrets.length, matched: items.length, offset: args.offset ?? 0, grantCounts: { [data.secrets[1]?.id]: 2 }, directReadIds: [data.secrets[0]?.id] }; }
    if (command === 'secret_broker_status') return { running: true, error: null, endpoint: 'local' };
    if (['list_secret_executors', 'list_secret_grants', 'list_secret_audit'].includes(command)) return [];
    if (command === 'secret_access_options') return { cli: { executable: '/Applications/Cliora.app', entry: '--secret' }, installations: await internals.invoke('list_secret_installations'), executors: [{ id: 'e1', label: '发布到制品库', executable: '/usr/bin/env', args: ['npm', 'publish'], channel: 'env', envName: 'NPM_TOKEN' }], grants: [], directReads: [], availablePrograms: ['curl'], referenceAliases: {} };
    if (command === 'list_secret_installations') return [{ id: '11111111-0000-4000-8000-000000000001', label: '本机终端', kind: 'cli', targetId: null, revoked: false, directReadOnly: false, createdAt: NOW_VALUE }, { id: '22222222-0000-4000-8000-000000000002', label: '工作台助手', kind: 'mcp', targetId: null, revoked: false, directReadOnly: false, createdAt: NOW_VALUE }];
    return invoke(command, args);
  };
  const NOW_VALUE = Math.floor(Date.now() / 1000);
}

const openLibrary = (tab) => async (page, { en }) => {
  await page.getByRole('navigation', { name: en ? 'Pages' : '页面' }).getByRole('button', { name: en ? 'Library' : '资料库', exact: true }).click();
  const names = en ? { prompt: 'Prompts', rule: 'Long-term rules', mcp: 'MCP', skill: 'Skill', secrets: 'Secrets' } : { prompt: '提示词', rule: '长期规则', mcp: 'MCP', skill: 'Skill', secrets: '密钥' };
  await page.getByRole('tab', { name: new RegExp(`^${names[tab]}`) }).first().click();
  await page.getByRole('status', { name: /正在/ }).waitFor({ state: 'hidden' }).catch(() => {});
};
const library = (name, tab, extra = {}) => ({ name: `library-${name}`, folder: 'library', overrides: libraryOverrides, data: libraryData(extra.options), rows: '[data-library-split] li', ...extra, run: async (page, context) => { await openLibrary(tab)(page, context); await extra.after?.(page, context); } });

/** A paired phone, the network choices and the tables behind the remote control page. */
function settingsOverrides(data) {
  const internals = window.__TAURI_INTERNALS__;
  const invoke = internals.invoke;
  const now = Math.floor(Date.now() / 1000);
  const device = (id, name, platform, permission, ago, transport) => ({ deviceId: id, name, platform, pubkeyB64: 'B'.repeat(43) + '=', permission, createdAt: now - 864000, lastSeenAt: now - ago, lastTransport: transport, revokedAt: null });
  const devices = [device('d1', 'iPhone 16 Pro', 'ios', 'readonly', 90, 'lan'), device('d2', 'Pixel 9', 'android', 'control', 7200, 'relay'), device('d3', '会议室平板（只在演示时使用，平时放在三楼前台）', 'web', 'readonly', 400000, 'tailscale')];
  const channels = [{ channelId: 'c1', kind: 'ntfy', name: '值班提醒', endpointUrl: 'https://ntfy.example.com/cliora', hasCredential: true, enabled: true, events: ['approval', 'answer', 'failure'], lastStatus: 'ok', lastError: null, lastSentAt: now - 600, createdAt: now }];
  const status = {
    config: { enabled: true, bindPort: 37219, keepAwake: false, allowPersistentRules: false, hostName: 'Studio', hostId: 'host-01', hostPubkeyB64: 'A'.repeat(43) + '=', tunnelUrl: '', relayUrl: '', relayRoomId: '', hasRelayToken: false, notifyAlwaysExternal: false, updatedAt: now },
    hostFingerprint: 'A1B2-C3D4-E5F6-0718', running: !data.listenError, listenAddr: data.listenError ? null : '0.0.0.0:37219', listenError: data.listenError ?? null,
    endpoints: data.listenError ? [] : [{ kind: 'lan', url: 'ws://192.168.1.42:37219/ws', priority: 10 }, { kind: 'tailscale', url: 'ws://100.88.12.5:37219/ws', priority: 20 }],
    relay: { state: 'disabled', error: null, url: null, roomId: null }, quickTunnel: { available: true, binaryPath: '/usr/local/bin/cloudflared', state: 'idle', publicUrl: null, error: null, startedAt: null },
    webBundleEmbedded: true, activeConnections: data.listenError ? [] : [
      { connectionId: 'conn-1', deviceId: 'd1', deviceName: devices[0].name, transport: 'lan', connectedAt: now - 120 },
    ], activeDeviceCount: data.listenError ? 0 : 1, pairedDeviceCount: devices.length, pendingSecretApprovals: 0,
  };
  internals.invoke = async (command, args = {}) => {
    if (command === 'mobile_remote_status') return status;
    if (command === 'mobile_remote_list_devices') return devices;
    if (command === 'mobile_remote_list_notify_channels') return channels;
    if (command === 'mobile_remote_list_audit') return [];
    return invoke(command, args);
  };
}
const openSettings = (zh, english) => async (page, { en }) => {
  await page.getByRole('navigation', { name: en ? 'Pages' : '页面' }).getByRole('button', { name: en ? 'Settings' : '设置', exact: true }).click();
  await page.getByRole('tab', { name: en ? english : zh, exact: true }).click();
};
const settings = (name, zh, english, extra = {}) => ({ name: `settings-${name}`, folder: 'settings', overrides: settingsOverrides, data: extra.options ?? {}, rows: '.setting-row, [data-setting-row]', ...extra, run: async (page, context) => { await openSettings(zh, english)(page, context); await page.locator('dialog[open] :is(.setting-row, .settings-group, [data-mobile-remote-settings], section)').first().waitFor(); await page.locator('.skeleton-block').first().waitFor({ state: 'detached' }).catch(() => {}); await extra.after?.(page, context); } });

/** A store as long as a year of work leaves behind: 140 entries, long names and long descriptions. */
const topics = ['requirement-docs-new-not-revise', 'release-ritual', 'linux-build-server', 'user-profile', 'keep-adapter-code-inside-the-two-adapter-roots-and-register-new-suppliers-at-the-composition-root', 'terminal-paste', 'database-migrations'];
const notes = ['延续已关闭的需求时新建独立文档，不改动旧文档', '五处版本文件一起改，再提交、推送和打标签；已发布的标签不移动', '构建机需要虚拟显示和会话总线', '用中文简短回答，先给结论', '适配器只放在两个根目录下，共享服务不按名称分支', '粘贴大段文字时分块写入，并等待回显', '迁移只增加，不改已发布的步骤'];
const memoryStore = { claude_code: { ...memoryFixtures.claude_code, stores: [{ label: '/Users/demo/project/aurora-console', directory: '/Users/demo/.claude/projects/aurora/memory', entries: Object.fromEntries(Array.from({ length: 140 }, (_, index) => [`note-${index}`, `---\nname: ${topics[index % 7]}${index > 6 ? `-${index}` : ''}\ndescription: "${notes[index % 7]}"\nmetadata:\n  type: ${['feedback', 'project', 'reference', 'user'][index % 4]}\n  modified: ${new Date((NOW - index * DAY / 2) * 1000).toISOString()}\n---\n\n${notes[index % 7]}。\n\n## 何时使用\n\n- 新建需求之前\n- 改动公共接口时\n\n## 做法\n\n1. 先读现有文档。\n2. 写明影响范围。\n3. 附上验证结果。\n`])) }] } };
const memory = (name, extra = {}) => ({
  name: `memory-${name}`, folder: 'memory', rows: 'nav button[data-entry-id]', ...extra,
  install: async (page, { theme }) => { await page.addInitScript(installMemoryMock, { fixtures: extra.empty ? { claude_code: { ...memoryStore.claude_code, stores: [{ ...memoryStore.claude_code.stores[0], entries: {} }] } } : memoryStore, theme, unreadable: extra.unreadable }); await page.addInitScript(() => { const { invoke } = window.__TAURI_INTERNALS__; window.__TAURI_INTERNALS__.invoke = (command, args) => invoke(command === 'set_language' ? 'get_bootstrap' : command, args); }); },
  run: async (page, context) => {
    await page.getByRole('navigation', { name: context.en ? 'Pages' : '页面' }).getByRole('button', { name: context.en ? 'Tools' : '工具', exact: true }).click();
    await page.getByRole('tab', { name: context.en ? 'Memory' : '记忆', exact: true }).click();
    if (!extra.empty) await page.locator('nav button[data-entry-id]').first().waitFor();
    await extra.after?.(page, context);
  },
});

export const paperPageScenes = [
  library('prompts', 'prompt'),
  library('prompts-hover', 'prompt', { widths: [1160], after: async (page) => { await page.locator('[data-library-id]').nth(3).hover(); } }),
  library('prompts-select', 'prompt', { widths: [1160], after: async (page) => { for (const index of [1, 2, 3]) { await page.locator('[data-library-id]').nth(index).hover(); await page.locator('[data-library-id] input').nth(index).check(); } } }),
  library('prompts-noresult', 'prompt', { widths: [1160], after: async (page) => { await page.locator('[data-library-split] input[type="search"], [data-library-split] .search-field input').first().fill('没有这样的内容'); await page.locator('[data-state="no-results"]').waitFor(); } }),
  library('rules', 'rule'),
  library('mcp', 'mcp', { after: async (page) => { await page.locator('[data-mcp-id="mcp-3"] button').first().click(); } }),
  library('skills', 'skill'),
  library('secrets', 'secrets'),
  library('secrets-access', 'secrets', { widths: [1160], after: async (page) => { await page.getByRole('tab', { name: /AI/ }).last().click(); } }),
  library('prompt-edit', 'prompt', { after: async (page) => { await page.locator('[data-library-detail] button').filter({ hasText: /修改|Edit/ }).click(); await page.getByRole('dialog').waitFor(); } }),
  library('empty', 'prompt', { widths: [1160], options: { empty: true } }),
  library('error', 'mcp', { widths: [1160], options: { fail: true } }),
  settings('general', '通用', 'General'),
  settings('cli', 'CLI 工具', 'CLI tools'),
  settings('launch', '终端与启动', 'Terminal & launch'),
  settings('worktree', '工作树', 'Worktrees'),
  settings('mobile', '手机远程控制', 'Mobile remote'),
  settings('mobile-devices', '手机远程控制', 'Mobile remote', { widths: [1160], after: async (page) => { await page.getByText('iPhone 16 Pro').first().scrollIntoViewIfNeeded(); } }),
  settings('mobile-error', '手机远程控制', 'Mobile remote', { widths: [1160], options: { listenError: '端口 37219 已被占用' } }),
  { name: 'palette', folder: 'dialogs', overrides: settingsOverrides, data: {}, rows: '[role="option"]', run: async (page) => { await page.keyboard.press('ControlOrMeta+k'); await page.locator('dialog[open] [role="option"]').first().waitFor(); } },
  { name: 'shortcuts', folder: 'dialogs', widths: [1160], overrides: settingsOverrides, data: {}, run: async (page, { en }) => { await openSettings('通用', 'General')(page, { en }); await page.getByRole('button', { name: en ? 'Keyboard shortcuts' : '键盘快捷键' }).last().click(); await page.locator('dialog[open]').nth(1).waitFor(); } },
  memory('list'),
  memory('reading', { after: async (page) => { await page.locator('nav button[data-entry-id]').nth(2).click(); await page.locator('article').first().waitFor(); } }),
  memory('empty', { widths: [1160], empty: true }),
];
